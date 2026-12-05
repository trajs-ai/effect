/**
 * One leased DuckDB connection: prepared and unprepared execution, parameter
 * encoding, streaming results, interruption and transaction bookkeeping.
 *
 * **Details**
 *
 * A `DuckdbConnection` wraps a native `@duckdb/node-api` connection and
 * implements the `effect/sql/SqlConnection` contract. Statements the driver
 * compiled arrive as a single SQL string plus binds:
 *
 * - the engine's own parser (`extractStatements`) decides whether the text is
 *   one statement; a parameterized statement is prepared from that extraction
 *   once, bound and executed, and a script keeps the unprepared path;
 * - `withInterrupt` maps a native failure to `SqlError` and interrupts the
 *   engine when the fiber is interrupted, because a statement keeps running on
 *   DuckDB's worker threads otherwise;
 * - a streaming result is pulled one native chunk at a time and must be closed
 *   by its finalizer, which first interrupts the engine and waits for any
 *   in-flight fetch, or the connection stays busy with `Resource In Use`.
 *
 * The connection records whether a transaction is open from the SQL it runs, so
 * the pool can answer the client's `isTransaction`. DuckDB has no savepoints,
 * so nested transactions join the open one instead of nesting.
 *
 * @internal
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import type { Connection } from "effect/sql/SqlConnection"
import { SqlError, SqlSyntaxError, UnknownError } from "effect/sql/SqlError"
import * as Stream from "effect/Stream"
import * as DuckdbError from "./DuckdbError.ts"
import { DuckdbCodecError, encodeValue } from "./DuckdbTypeCodec.ts"
import type { DuckdbResultRepresentation } from "./DuckdbTypeCodec.ts"
import { extractStatements } from "./internal/DuckdbStatements.ts"

/**
 * A `SqlConnection` that also reports whether a transaction is currently open.
 *
 * @internal
 * @since 4.0.0
 */
export interface DuckdbConnection extends Connection {
  readonly isTransaction: () => boolean
}

/**
 * Opens one native connection and adapts it to the `SqlConnection` contract.
 *
 * @internal
 * @since 4.0.0
 */
export const makeConnection = (
  instance: Duckdb.DuckDBInstance,
  representation: DuckdbResultRepresentation
): Effect.Effect<DuckdbConnection, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const raw = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => instance.connect(),
        catch: (cause) =>
          new SqlError({
            reason: DuckdbError.classifyError(
              cause,
              "DuckdbClient: Failed to open a connection",
              "connect",
              "connection"
            )
          })
      }),
      (connection) => Effect.sync(() => connection.disconnectSync())
    )
    const state = { inTransaction: false }

    const readRows = (
      reader: Duckdb.DuckDBResultReader,
      transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
    ) => {
      try {
        const rows = representation === "json"
          ? reader.getRowObjectsJson()
          : representation === "raw"
          ? reader.getRowObjects()
          : reader.getRowObjectsJS()
        return transformRows ? transformRows(rows as ReadonlyArray<object>) : rows
      } finally {
        reader.closeSync()
      }
    }

    const readValues = (reader: Duckdb.DuckDBResultReader) => {
      try {
        return representation === "json"
          ? reader.getRowsJson()
          : representation === "raw"
          ? reader.getRows()
          : reader.getRowsJS()
      } finally {
        reader.closeSync()
      }
    }

    const runStatement = (
      sql: string,
      params: ReadonlyArray<unknown>,
      message: string,
      operation: string
    ) =>
      withInterrupt(
        raw,
        // Passing an empty array would make the driver prepare the statement,
        // which rejects scripts. An absent value keeps unprepared execution
        // able to run a multi-statement script.
        async () => raw.runAndReadAll(sql, params.length === 0 ? undefined : await encodeParameters(raw, sql, params)),
        message,
        operation
      ).pipe(Effect.tap(() => Effect.sync(() => applyTransactionState(state, sql))))

    /**
     * Executes one statement, preparing it once when parameters are present.
     *
     * The engine is the authority on statement boundaries, so
     * `extractStatements` decides whether the text is a single statement. A
     * parameterized statement is then prepared from that same extraction,
     * instead of extracting and preparing a second time inside
     * `runAndReadAll` / `stream`. Zero-parameter statements and text the engine
     * cannot extract (empty input or a syntax error) keep the unprepared path,
     * which also lets DuckDB report its own error.
     */
    const runSingle = <A>(
      sql: string,
      params: ReadonlyArray<unknown>,
      message: string,
      operation: string,
      runPrepared: PreparedRun<A>,
      runUnprepared: () => Promise<A>
    ) =>
      Effect.flatMap(
        extractStatements(raw, sql),
        (extracted) => {
          if (extracted !== undefined && extracted.count > 1) {
            return Effect.fail(multipleStatementsError(sql))
          }
          const execute = extracted !== undefined && params.length > 0
            ? () => runPreparedStatement(extracted, params, runPrepared)
            : runUnprepared
          return withInterrupt(raw, execute, message, operation)
        }
      ).pipe(Effect.tap(() => Effect.sync(() => applyTransactionState(state, sql))))

    const run = (sql: string, params: ReadonlyArray<unknown>) =>
      runSingle(
        sql,
        params,
        "DuckdbClient: Failed to execute statement",
        "execute",
        (prepared) => prepared.runAndReadAll(),
        async () => raw.runAndReadAll(sql, params.length === 0 ? undefined : await encodeParameters(raw, sql, params))
      )

    const runUnprepared = (sql: string, params: ReadonlyArray<unknown>) =>
      runStatement(sql, params, "DuckdbClient: Failed to execute unprepared statement", "executeUnprepared")

    /**
     * Opens a streaming result. Unlike `runAndReadAll`, this returns before any
     * row has been fetched, so the connection stays busy until the result is
     * read to the end or closed.
     */
    const openStream = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.map(
        runSingle(
          sql,
          params,
          "DuckdbClient: Failed to execute streaming statement",
          "stream",
          (prepared) => prepared.stream(),
          async () => raw.stream(sql, params.length === 0 ? undefined : await encodeParameters(raw, sql, params))
        ),
        (result) => ({ result, streamState: newStreamState() })
      )

    return identity<DuckdbConnection>({
      isTransaction: () => state.inTransaction,
      execute(sql, params, transformRows) {
        return Effect.map(run(sql, params), (reader) => readRows(reader, transformRows))
      },
      executeRaw(sql, params) {
        return run(sql, params)
      },
      executeValues(sql, params) {
        return Effect.map(run(sql, params), readValues)
      },
      executeValuesUnprepared(sql, params) {
        return Effect.map(runUnprepared(sql, params), readValues)
      },
      executeUnprepared(sql, params, transformRows) {
        return Effect.map(runUnprepared(sql, params), (reader) => readRows(reader, transformRows))
      },
      executeStream(sql, params, transformRows) {
        return Stream.unwrap(
          Effect.acquireRelease(
            openStream(sql, params),
            ({ result, streamState }) =>
              // A finalizer cannot be interrupted: it interrupts the engine,
              // waits for any in-flight fetch to settle, then destroys the
              // result. Releasing the connection before that would surface
              // `Resource In Use Error` on the next statement.
              Effect.gen(function*() {
                if (!streamState.done) {
                  raw.interrupt()
                }
                const inflight = streamState.inflight
                if (inflight !== undefined) {
                  yield* Effect.promise(() => inflight.then(() => undefined, () => undefined))
                }
                result.closeSync()
              })
          ).pipe(
            Effect.map(({ result, streamState }) => readStream(raw, result, streamState, representation, transformRows))
          )
        )
      }
    })
  })

/**
 * Converts one `DuckDBDataChunk` to row objects, using the same
 * representation the materialized paths use.
 */
const decodeStreamChunk = (
  chunk: Duckdb.DuckDBDataChunk,
  columnNames: ReadonlyArray<string>,
  representation: DuckdbResultRepresentation
): ReadonlyArray<object> => {
  if (representation === "raw") {
    return chunk.getRowObjects(columnNames) as ReadonlyArray<object>
  }
  const values = representation === "json"
    ? chunk.convertRows(Duckdb.JsonDuckDBValueConverter)
    : chunk.convertRows(Duckdb.JSDuckDBValueConverter)
  return values.map((values) => {
    const row: Record<string, unknown> = {}
    for (let index = 0; index < columnNames.length; index++) {
      row[columnNames[index]] = values[index]
    }
    return row
  })
}

/**
 * Streams a `DuckDBResult` one native chunk at a time.
 *
 * **Details**
 *
 * Each `fetchChunk` yields one `DuckDBDataChunk` (2,048 rows for a range scan)
 * and the rows are converted and handed downstream before the next fetch, so
 * the driver never holds more than one chunk. The result itself is closed by
 * `executeStream`'s finalizer, which also interrupts the connection when the
 * consumer stops early: a streaming result that is left unread blocks its
 * connection with a `Resource In Use Error`.
 */
/**
 * Mutable bookkeeping for one streaming result: whether the engine has no more
 * rows, and the fetch that is currently in flight (so the scope finalizer can
 * wait for it before destroying the result).
 */
interface StreamState {
  done: boolean
  inflight: Promise<unknown> | undefined
}

const newStreamState = (): StreamState => ({ done: false, inflight: undefined })

const readStream = (
  connection: Duckdb.DuckDBConnection,
  result: Duckdb.DuckDBResult,
  state: StreamState,
  representation: DuckdbResultRepresentation,
  transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
): Stream.Stream<object, SqlError> => {
  const columnNames = result.deduplicatedColumnNames()
  const pull = Effect.callback<ReadonlyArray<object> | undefined, SqlError>((resume) => {
    if (state.done) {
      resume(Effect.succeed(undefined))
      return
    }
    let settled = false
    const fetch = result.fetchChunk()
    state.inflight = fetch
    fetch.then(
      (chunk) => {
        settled = true
        state.inflight = undefined
        if (chunk === null || chunk.rowCount === 0) {
          state.done = true
          resume(Effect.succeed(undefined))
          return
        }
        try {
          resume(Effect.succeed(decodeStreamChunk(chunk, columnNames, representation)))
        } catch (cause) {
          resume(
            Effect.fail(
              new SqlError({
                reason: new UnknownError({
                  message: "DuckdbClient: Failed to convert a streamed chunk",
                  operation: "stream",
                  cause
                })
              })
            )
          )
        }
      },
      (cause) => {
        settled = true
        state.inflight = undefined
        resume(
          Effect.fail(
            new SqlError({
              reason: cause instanceof DuckdbCodecError
                ? new UnknownError({
                  message: cause.message,
                  operation: "stream",
                  cause
                })
                : DuckdbError.classifyError(cause, "DuckdbClient: Failed to read a streamed chunk", "stream")
            })
          )
        )
      }
    )
    return Effect.sync(() => {
      // A fetch runs on DuckDB's worker threads; stopping the fiber alone does
      // not stop the query.
      if (!settled) {
        connection.interrupt()
      }
    })
  })

  return Stream.paginate<undefined, object, SqlError>(undefined, () =>
    Effect.map(pull, (rows) => {
      if (rows === undefined) {
        return [[], Option.none<undefined>()] as const
      }
      return [transformRows ? transformRows(rows) : rows, Option.some(undefined)] as const
    }))
}

const multipleStatementsError = (sql: string): SqlError =>
  new SqlError({
    reason: new SqlSyntaxError({
      message: "DuckdbClient: a statement cannot contain multiple SQL statements. " +
        "Run the script through executeUnprepared (`sql.unsafe(...).unprepared`) or execute each statement separately. " +
        `Received: ${sql.length > 160 ? `${sql.slice(0, 157)}...` : sql}`,
      cause: undefined,
      operation: "execute"
    })
  })

const withInterrupt = <A>(
  connection: Duckdb.DuckDBConnection,
  run: () => Promise<A>,
  message: string,
  operation: string
): Effect.Effect<A, SqlError> =>
  Effect.callback<A, SqlError>((resume) => {
    let settled = false
    run().then(
      (value) => {
        settled = true
        resume(Effect.succeed(value))
      },
      (cause) => {
        settled = true
        resume(
          Effect.fail(
            new SqlError({
              reason: cause instanceof DuckdbCodecError
                ? new UnknownError({ message: cause.message, operation, cause })
                : DuckdbError.classifyError(cause, message, operation)
            })
          )
        )
      }
    )
    return Effect.sync(() => {
      // An interrupted statement keeps running on the DuckDB worker threads
      // unless the connection is told to cancel it.
      if (!settled) {
        connection.interrupt()
      }
    })
  })

type PreparedRun<A> = (prepared: Duckdb.DuckDBPreparedStatement) => Promise<A>

/**
 * Reads the type DuckDB inferred for one placeholder. A single placeholder
 * whose type cannot be inferred (`select ? as x`) throws; the caller records
 * `undefined` and lets {@link encodeValue} decide whether the value can still
 * be bound by driver inference.
 */
const parameterType = (
  prepared: Duckdb.DuckDBPreparedStatement,
  index: number
): Duckdb.DuckDBType | undefined => {
  try {
    return prepared.parameterType(index)
  } catch {
    return undefined
  }
}

/**
 * Runs a single prepared statement.
 *
 * The statement comes from `extractStatements`, so DuckDB parses and plans the
 * SQL exactly once per execution; the types read from that same prepared
 * statement encode `Date`, array, struct and `BLOB` parameters, and binding
 * uses the encoded values directly. `destroySync` runs in `finally` so an
 * interrupted or failed execution still releases the statement.
 */
const runPreparedStatement = async <A>(
  extracted: Duckdb.DuckDBExtractedStatements,
  params: ReadonlyArray<unknown>,
  run: PreparedRun<A>
): Promise<A> => {
  const prepared = await extracted.prepare(0)
  try {
    const values = params.map((value, index) => encodeValue(value, parameterType(prepared, index + 1)))
    prepared.bind(values)
    return await run(prepared)
  } finally {
    prepared.destroySync()
  }
}

/**
 * Reads the parameter type DuckDB inferred for each placeholder, so a
 * `Date`, array, object or `Uint8Array` can be encoded before binding.
 *
 * This is the unprepared fallback: it prepares separately, so it is only used
 * for text the engine cannot extract as a single statement. `prepare` can fail
 * for a statement the driver rejects at prepare time; in that case the values
 * fall back to driver inference and the actual execution reports the SQL
 * error.
 */
const parameterTypes = async (
  connection: Duckdb.DuckDBConnection,
  sql: string,
  count: number
): Promise<ReadonlyArray<Duckdb.DuckDBType | undefined> | undefined> => {
  let prepared: Duckdb.DuckDBPreparedStatement
  try {
    prepared = await connection.prepare(sql)
  } catch {
    return undefined
  }
  try {
    const types: Array<Duckdb.DuckDBType | undefined> = []
    for (let index = 1; index <= count; index++) {
      types.push(parameterType(prepared, index))
    }
    return types
  } finally {
    prepared.destroySync()
  }
}

const encodeParameters = async (
  connection: Duckdb.DuckDBConnection,
  sql: string,
  params: ReadonlyArray<unknown>
): Promise<Array<Duckdb.DuckDBValue>> => {
  if (params.length === 0) return []
  const types = await parameterTypes(connection, sql, params.length)
  return params.map((value, index) => encodeValue(value, types?.[index]))
}

const transactionCommand = (sql: string): "begin" | "end" | undefined => {
  const normalized = sql.trimStart().toUpperCase()
  if (normalized.startsWith("BEGIN") || normalized.startsWith("START TRANSACTION")) {
    return "begin"
  }
  if (normalized.startsWith("COMMIT") || normalized.startsWith("END") || normalized.startsWith("ABORT")) {
    return "end"
  }
  if (normalized.startsWith("ROLLBACK") && !normalized.startsWith("ROLLBACK TO")) {
    return "end"
  }
  return undefined
}

const applyTransactionState = (state: { inTransaction: boolean }, sql: string) => {
  const command = transactionCommand(sql)
  if (command !== undefined) {
    state.inTransaction = command === "begin"
  }
}
