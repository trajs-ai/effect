/**
 * DuckDB driver for Effect SQL, backed by `@duckdb/node-api`.
 *
 * **Details**
 *
 * This module provides both the DuckDB-specific {@link DuckdbClient} service
 * and the generic {@link Client.SqlClient} service. `make` opens a DuckDB
 * instance through the process-wide instance cache, creates a scoped
 * connection provider, pings the database by default, and closes every
 * connection and the instance when its scope ends.
 *
 * The instance is shared per database path: two layers built for the same file
 * reuse one `DuckDBInstance`, which keeps DuckDB from mounting the same
 * database twice in a process. Connections are acquired from a serialized
 * single connection by default; pass `connectionStrategy` to swap in another
 * policy, such as {@link pooledConnections}.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import * as Client from "effect/sql/SqlClient"
import type { Acquirer, Borrower, Connection } from "effect/sql/SqlConnection"
import { SqlError, SqlSyntaxError, UnknownError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import * as Stream from "effect/Stream"
import * as DuckdbError from "./DuckdbError.ts"
import { insertQuery as compileInsert } from "./DuckdbInsert.ts"
import type { DuckdbInsertOptions } from "./DuckdbInsert.ts"
import { DuckdbCodecError, encodeValue } from "./DuckdbTypeCodec.ts"
import type { DuckdbResultRepresentation } from "./DuckdbTypeCodec.ts"
import { extractStatements } from "./internal/DuckdbStatements.ts"

const ATTR_DB_SYSTEM_NAME = "db.system.name"
const ATTR_DB_NAMESPACE = "db.namespace"

const DEFAULT_FILENAME = ":memory:"

const ATTACH_TYPES: ReadonlySet<string> = new Set([
  "duckdb",
  "sqlite",
  "postgres",
  "mysql",
  "iceberg",
  "delta",
  "quack"
])

const ATTACH_OPTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const sqlStringLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`

const sqlIdentifier = (value: string): string => `"${value.replaceAll("\"", "\"\"")}"`

/**
 * Turns one attachment configuration into the `ATTACH` statement the client
 * executes at startup.
 *
 * **Details**
 *
 * The alias is quoted as an identifier and the URL as a string literal, with
 * embedded quotes doubled, so neither can add SQL tokens. `type` becomes
 * `TYPE <name>` — DuckDB otherwise infers the scanner from the URL, which fails
 * for a remote `quack:` URI. Option names are validated and upper-cased;
 * booleans become bare options (`READ_ONLY`), strings are quoted and numbers are
 * emitted as-is.
 *
 * **Example** (Attaching a Quack server)
 *
 * ```ts
 * attachStatement({
 *   alias: "remote",
 *   url: "quack:127.0.0.1:9494",
 *   type: "quack",
 *   options: { token: "secret" }
 * })
 * // ATTACH 'quack:127.0.0.1:9494' AS "remote" (TYPE quack, TOKEN 'secret')
 * ```
 *
 * An invalid configuration throws, because it cannot produce one safe
 * statement; the client validates its `attach` entries before opening the
 * database.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const attachStatement = (config: DuckdbAttachConfig): string => {
  if (config.alias.trim().length === 0) {
    throw new Error("DuckdbClient: attach alias must be a non-empty identifier")
  }
  if (config.url.length === 0) {
    throw new Error("DuckdbClient: attach url must be a non-empty string")
  }
  if (config.type !== undefined && !ATTACH_TYPES.has(config.type)) {
    throw new Error(
      `DuckdbClient: attach type must be one of ${[...ATTACH_TYPES].join(", ")}, received ${String(config.type)}`
    )
  }

  const options: Array<string> = []
  if (config.type !== undefined) {
    options.push(`TYPE ${config.type}`)
  }
  for (const [key, value] of Object.entries(config.options ?? {})) {
    if (!ATTACH_OPTION_NAME.test(key)) {
      throw new Error(`DuckdbClient: attach option name must be an identifier, received ${JSON.stringify(key)}`)
    }
    const name = key.toUpperCase()
    if (typeof value === "boolean") {
      options.push(value ? name : `${name} FALSE`)
    } else if (typeof value === "number") {
      options.push(`${name} ${value}`)
    } else if (typeof value === "string") {
      options.push(`${name} ${sqlStringLiteral(value)}`)
    } else {
      throw new Error(
        `DuckdbClient: attach option ${JSON.stringify(key)} must be a string, number or boolean`
      )
    }
  }

  const statement = `ATTACH ${sqlStringLiteral(config.url)} AS ${sqlIdentifier(config.alias)}`
  return options.length === 0 ? statement : `${statement} (${options.join(", ")})`
}

/**
 * Unique runtime identifier used to tag `DuckdbClient` values.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export const TypeId: TypeId = "~@effect/sql-duckdb/DuckdbClient"

/**
 * Type-level literal for the `DuckdbClient` runtime identifier.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export type TypeId = "~@effect/sql-duckdb/DuckdbClient"

/**
 * DuckDB-specific `SqlClient` extension with access to its configuration and
 * the underlying `DuckDBInstance`.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export interface DuckdbClient extends Client.Base {
  readonly [TypeId]: TypeId
  readonly config: DuckdbClientConfig
  /**
   * The `@duckdb/node-api` instance behind this client, for driver features
   * the SQL client does not wrap, such as appenders or custom functions.
   * Requests made directly on it bypass this client's connection strategy,
   * tracing and interruption handling. It is closed with the client's scope.
   */
  readonly instance: Duckdb.DuckDBInstance
  /**
   * Compiles and executes one multi-row `INSERT` through this client, returning
   * the `RETURNING` rows (an empty array without a `RETURNING` projection).
   * See `DuckdbInsert.insertQuery` for the accepted options.
   */
  readonly insertQuery: <A extends object = Record<string, unknown>>(
    options: DuckdbInsertOptions
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>
}

/**
 * Service tag for the active DuckDB SQL client.
 *
 * **When to use**
 *
 * Use to access or provide a DuckDB SQL client through the Effect context.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export const DuckdbClient = Context.Service<DuckdbClient, DuckdbClient & Client.SqlClient>(
  "@effect/sql-duckdb/DuckdbClient"
)

/**
 * Data-source types DuckDB can attach.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbAttachType =
  | "duckdb"
  | "sqlite"
  | "postgres"
  | "mysql"
  | "iceberg"
  | "delta"
  | "quack"

/**
 * One database attached to the client's instance at startup.
 *
 * **Details**
 *
 * `url` is whatever DuckDB's `ATTACH` accepts for the chosen `type`: a file
 * path for `duckdb` and `sqlite`, a Quack RPC URI such as
 * `quack:host:port` for `quack`, or a connection string for `postgres`,
 * `mysql`, `iceberg` and `delta`. `options` become `ATTACH` options, for
 * example `{ read_only: true }` or `{ token: "..." }` for Quack.
 *
 * `ATTACH` is a catalog-level operation, so the attached databases are visible
 * on every connection the client leases, including pooled strategies.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbAttachConfig {
  /**
   * Catalog name used in `catalog.schema.table` references.
   */
  readonly alias: string
  /**
   * File path or connection string passed to `ATTACH` as a string literal.
   */
  readonly url: string
  /**
   * Data-source type. DuckDB can infer it from some URLs, but an explicit type
   * is required for a remote scheme such as `quack:` and prevents a file
   * extension from choosing the wrong scanner.
   */
  readonly type?: DuckdbAttachType | undefined
  /**
   * `ATTACH` options. Booleans become bare options (`READ_ONLY`), strings become
   * quoted literals (`TOKEN 'secret'`) and numbers are emitted as-is.
   */
  readonly options?: Readonly<Record<string, string | number | boolean>> | undefined
}

/**
 * Configuration for creating a DuckDB client, combining
 * `@duckdb/node-api` instance options with optional Effect-side span
 * attributes and query/result name transforms.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbClientConfig {
  /**
   * Database file path, or `":memory:"` to keep the database in memory
   * (default: `":memory:"`). File paths are opened through the process-wide
   * instance cache, so every client for the same path shares one
   * `DuckDBInstance`; in-memory databases are never shared.
   */
  readonly filename?: string | undefined
  /**
   * Options passed to `DuckDBInstance.fromCache` as-is. Keys and values follow
   * DuckDB's configuration, such as `"threads"` or
   * `"storage_compatibility_version"`.
   */
  readonly options?: Record<string, string> | undefined
  /**
   * Worker threads used by the instance, mapped to the DuckDB `threads`
   * option. Overrides the same key in `options`.
   */
  readonly threads?: number | undefined
  /**
   * Opens the database read-only, mapped to the DuckDB `access_mode` option
   * (`READ_ONLY` or `READ_WRITE`). Overrides the same key in `options`.
   */
  readonly readOnly?: boolean | undefined
  /**
   * Storage format compatibility version, mapped to the DuckDB
   * `storage_compatibility_version` option. Overrides the same key in
   * `options`.
   */
  readonly storageCompatibilityVersion?: string | undefined
  /**
   * Skip the startup ping (default: `false`). Set to `true` to build the
   * client without running a statement and handle connection failures per
   * statement.
   */
  readonly disableInitialPing?: boolean | undefined
  /**
   * Connection policy used by this client. Defaults to
   * {@link serializedConnections}: one connection per client, serialized across
   * statements.
   */
  readonly connectionStrategy?: DuckdbConnectionStrategy | undefined
  /**
   * Databases attached to the instance when the client starts, after the
   * instance opens and before the initial ping. Each entry runs one `ATTACH`
   * statement, so the catalogs are ready for the first user statement and are
   * shared by every connection the strategy leases.
   *
   * A failure to attach fails client construction with the same `SqlError`
   * reason DuckDB reported, under a message naming the alias. `attachStatement`
   * turns one entry into the exact SQL text.
   */
  readonly attach?: ReadonlyArray<DuckdbAttachConfig> | undefined
  /**
   * Row representation for query results (default: `"js"`).
   *
   * **Details**
   *
   * - `"js"`: `getRowObjectsJS`, JavaScript built-ins such as `Date`, `bigint`
   *   and `Uint8Array` (`DECIMAL` is a `number`).
   * - `"json"`: `getRowObjectsJson`, JSON-safe strings for values that have no
   *   lossless JSON form, such as `BIGINT`, `DECIMAL` and timestamps.
   * - `"raw"`: `getRowObjects`, specialized `DuckDB*Value` wrappers.
   *
   * The choice only affects how a result is read; the SQL text, parameter
   * binding and execution path are identical in all three modes.
   */
  readonly resultRepresentation?: DuckdbResultRepresentation | undefined
  readonly spanAttributes?: Record<string, unknown> | undefined
  readonly transformResultNames?: ((str: string) => string) | undefined
  readonly transformQueryNames?: ((str: string) => string) | undefined
}

/**
 * The connection leasing and transaction-state facilities a DuckDB client
 * needs, produced from one `DuckDBInstance`.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbConnectionProvider {
  readonly acquirer: Acquirer
  readonly borrower: Borrower
  readonly isTransaction: (connection: Connection) => boolean
}

/**
 * Creates the connection provider for a client. A strategy owns every
 * connection it opens and must close them when its scope ends.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbConnectionStrategy = (
  instance: Duckdb.DuckDBInstance,
  options?: DuckdbConnectionStrategyOptions
) => Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope>

/**
 * Options a connection strategy honors when it opens its connections.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbConnectionStrategyOptions {
  /**
   * Row representation read by the connections this strategy opens. Defaults
   * to `"js"`; the client passes its own configuration here.
   */
  readonly resultRepresentation?: DuckdbResultRepresentation | undefined
}

interface DuckdbConnection extends Connection {
  readonly isTransaction: () => boolean
}

/**
 * Connection strategy that opens one connection and serializes every
 * statement, transaction and reserved connection through it.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const serializedConnections: DuckdbConnectionStrategy = (
  instance,
  options
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> =>
  makeConnectionPool(instance, 1, options?.resultRepresentation ?? "js")

/**
 * Connection strategy that opens `size` connections and leases one per
 * statement; transactions hold a connection for their whole duration. DuckDB
 * allows concurrent readers, but concurrent writers on one file conflict, so
 * a pool is only useful for read-heavy workloads.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const pooledConnections = (size: number): DuckdbConnectionStrategy => {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`DuckdbClient: pool size must be a positive integer, received ${size}`)
  }
  return (instance, options) => makeConnectionPool(instance, size, options?.resultRepresentation ?? "js")
}

const makeConnectionPool = (
  instance: Duckdb.DuckDBInstance,
  size: number,
  representation: DuckdbResultRepresentation
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const connections = yield* Effect.forEach(
      Array.from({ length: size }, (_, index) => index),
      () => makeConnection(instance, representation),
      { concurrency: "unbounded" }
    )
    const queue = yield* Queue.unbounded<DuckdbConnection>()
    yield* Effect.forEach(connections, (connection) => Queue.offer(queue, connection))

    const release = (connection: DuckdbConnection) => Queue.offer(queue, connection)

    return identity<DuckdbConnectionProvider>({
      acquirer: Effect.acquireRelease(Queue.take(queue), release),
      borrower: (f) => Effect.acquireUseRelease(Queue.take(queue), f, release),
      isTransaction: (connection) => (connection as DuckdbConnection).isTransaction()
    })
  })

const makeConnection = (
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

const instanceOptions = (options: DuckdbClientConfig): Record<string, string> => {
  const merged: Record<string, string> = { ...options.options }
  if (options.threads !== undefined) {
    merged["threads"] = String(options.threads)
  }
  if (options.readOnly !== undefined) {
    merged["access_mode"] = options.readOnly ? "READ_ONLY" : "READ_WRITE"
  }
  if (options.storageCompatibilityVersion !== undefined) {
    merged["storage_compatibility_version"] = options.storageCompatibilityVersion
  }
  return merged
}

/**
 * Creates a `DuckdbClient` that opens the instance through the process-wide
 * instance cache, reuses it across clients for the same path, and closes it
 * when its scope ends. It pings DuckDB by default and maps failures to
 * `SqlError`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const make = (
  options: DuckdbClientConfig
): Effect.Effect<DuckdbClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> => {
  const attachments = (options.attach ?? []).map((config) => ({
    alias: config.alias,
    statement: attachStatement(config)
  }))
  return Effect.gen(function*() {
    const filename = options.filename ?? DEFAULT_FILENAME
    const compiler = makeCompiler(options.transformQueryNames)
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    const instance = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => Duckdb.DuckDBInstance.fromCache(filename, instanceOptions(options)),
        catch: (cause) =>
          new SqlError({
            reason: DuckdbError.classifyError(
              cause,
              "DuckdbClient: Failed to open the database",
              "connect",
              "connection"
            )
          })
      }),
      (instance) => Effect.sync(() => instance.closeSync())
    )

    const provider = yield* (options.connectionStrategy ?? serializedConnections)(instance, {
      resultRepresentation: options.resultRepresentation
    })

    if (attachments.length > 0 || options.disableInitialPing !== true) {
      yield* Effect.scoped(
        provider.acquirer.pipe(
          Effect.flatMap((connection) =>
            Effect.gen(function*() {
              for (const attachment of attachments) {
                yield* connection.executeUnprepared(attachment.statement, [], undefined).pipe(
                  Effect.mapError((error) => attachFailure(attachment.alias, error))
                )
              }
              if (options.disableInitialPing !== true) {
                yield* connection.executeUnprepared("SELECT 1", [], undefined)
              }
            })
          )
        )
      )
    }

    const client = yield* Client.make({
      driver: "duckdb",
      acquirer: provider.acquirer,
      borrower: provider.borrower,
      compiler,
      isTransaction: provider.isTransaction,
      spanAttributes: Object.entries({
        [ATTR_DB_SYSTEM_NAME]: "duckdb",
        [ATTR_DB_NAMESPACE]: filename,
        ...options.spanAttributes
      }),
      transformRows
    })

    // DuckDB has no `SAVEPOINT`, so a nested transaction cannot be a savepoint.
    // It joins the transaction already open in this fiber instead: the body
    // runs on the same connection, commits nothing on its own, and a failure
    // propagates to the outer level, which rolls the whole transaction back.
    // Capture the generic implementation before replacing it, so the wrapper
    // cannot call itself.
    const runTransaction = client.withTransaction
    const withTransaction: Client.Base["withTransaction"] = (effect) =>
      Effect.withFiber((fiber) =>
        Option.isSome(Context.getOption(fiber.context, client.transactionService))
          ? effect
          : runTransaction(effect)
      )

    return Object.assign(client, {
      [TypeId]: TypeId as TypeId,
      config: options,
      instance,
      withTransaction,
      insertQuery: <A extends object = Record<string, unknown>>(insertOptions: DuckdbInsertOptions) =>
        Effect.try({
          try: () => compileInsert(insertOptions),
          catch: (cause) =>
            new SqlError({
              reason: new UnknownError({
                message: cause instanceof Error ? cause.message : String(cause),
                operation: "insert",
                cause
              })
            })
        }).pipe(
          Effect.flatMap((query) => client.unsafe<A>(query.sql, query.params))
        )
    })
  })
}

const attachFailure = (alias: string, error: SqlError): SqlError => {
  const cause = (error.reason as { readonly cause?: unknown }).cause
  return new SqlError({
    reason: DuckdbError.classifyError(
      cause ?? error,
      `DuckdbClient: Failed to attach database "${alias}"`,
      "connect",
      "unknown"
    )
  })
}

/**
 * Provides both `DuckdbClient` and generic `SqlClient` services from a
 * `Config`-backed DuckDB client configuration.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layerConfig: (
  config: Config.Wrap<DuckdbClientConfig>
) => Layer.Layer<DuckdbClient | Client.SqlClient, Config.ConfigError | SqlError> = (
  config: Config.Wrap<DuckdbClientConfig>
): Layer.Layer<DuckdbClient | Client.SqlClient, Config.ConfigError | SqlError> =>
  Layer.effectContext(
    Config.unwrap(config).pipe(
      Effect.flatMap(make),
      Effect.map((client) =>
        Context.make(DuckdbClient, client).pipe(
          Context.add(Client.SqlClient, client)
        )
      )
    )
  ).pipe(Layer.provide(Reactivity.layer))

/**
 * Provides both `DuckdbClient` and generic `SqlClient` services from a DuckDB
 * client configuration.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layer = (
  config: DuckdbClientConfig
): Layer.Layer<DuckdbClient | Client.SqlClient, SqlError> =>
  Layer.effectContext(
    Effect.map(make(config), (client) =>
      Context.make(DuckdbClient, client).pipe(
        Context.add(Client.SqlClient, client)
      ))
  ).pipe(Layer.provide(Reactivity.layer))

/**
 * Creates the SQL statement compiler for DuckDB.
 *
 * **Details**
 *
 * The canonical placeholder is `?`, DuckDB's auto-incrementing positional
 * form. Every interpolated value produces exactly one `?` and one entry in the
 * bind array, so placeholders and binds line up one to one by construction.
 * `$1` and `$name` stay available in hand-written SQL, because DuckDB accepts
 * them and the compiler never rewrites literal text; Effect's template API has
 * no way to name a parameter, so `?` is the only form it emits.
 *
 * Identifiers are wrapped in `"`, embedded quotes are doubled, and every dotted
 * segment is quoted separately, so `catalog.schema.table` becomes
 * `"catalog"."schema"."table"` and the case the identifier was defined with is
 * preserved.
 *
 * The compiler borrows the `sqlite` dialect name: DuckDB accepts the same
 * `?` placeholders, `RETURNING` and `ON CONFLICT` shapes, and the shared
 * helpers (`sql.onDialect`, `sql.in`) then choose the branch that matches.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const makeCompiler = (transform?: (_: string) => string): Statement.Compiler =>
  Statement.makeCompiler({
    dialect: "sqlite",
    placeholder() {
      return "?"
    },
    onIdentifier: transform ?
      function(value, withoutTransform) {
        return withoutTransform ? escape(value) : escape(transform(value))
      } :
      escape,
    onRecordUpdate(placeholders, alias, columns, values, returning) {
      return [
        `(values ${placeholders}) AS ${alias}${columns}${returning ? ` RETURNING ${returning[0]}` : ""}`,
        returning ? values.flat().concat(returning[1]) : values.flat()
      ]
    },
    onCustom() {
      return ["", []]
    }
  })

const escape = Statement.defaultEscape("\"")
