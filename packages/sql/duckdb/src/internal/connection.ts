/**
 * The DuckDB adapter for the `effect/sql/SqlConnection` contract.
 *
 * **Details**
 *
 * A `DuckdbConnection` wraps a native `@duckdb/node-api` connection. Statements
 * the driver compiled arrive as a single SQL string plus binds:
 *
 * - the engine's parser decides whether the text is one statement, and a
 *   parameterized statement is prepared from that same extraction;
 * - parameters, result readers, streaming and interruption each live in their
 *   own internal module (`parameters`, `representations`, `stream`,
 *   `interrupt`).
 *
 * This module only assembles those parts. It does not track transaction state:
 * DuckDB exposes no query for it, so the driver never guesses from the SQL
 * text. A transaction is owned by the Effect wrapper that opened it; a raw
 * `BEGIN` is the caller's to close. DuckDB has no savepoints, so nested
 * transactions join the open one instead of nesting.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import type * as Scope from "effect/Scope"
import type { Connection } from "effect/sql/SqlConnection"
import { SqlError } from "effect/sql/SqlError"
import * as Stream from "effect/Stream"
import { classifyError } from "./classify.ts"
import { withInterrupt } from "./interrupt.ts"
import { encodeParameters, runPreparedStatement } from "./parameters.ts"
import { type DuckdbResultRepresentation, readRows, readValues } from "./representations.ts"
import { extractStatements, multipleStatementsError } from "./statements.ts"
import { newStreamState, readStream, releaseStream } from "./stream.ts"

/**
 * A connection opened from a `DuckDBInstance`.
 *
 * **Details**
 *
 * DuckDB has no API that reports whether a transaction is open, so this driver
 * adds no members to the generic `SqlConnection` contract that depend on
 * transaction state: the Effect wrapper that issued `BEGIN` owns the
 * transaction, and the connection itself stays unaware of it.
 *
 * `raw` is the native connection, exposed only so the appender can be created
 * on the same connection the client leased (which is what makes an append part
 * of the surrounding transaction). It is not part of the user-facing surface.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbConnection extends Connection {
  /**
   * The native `@duckdb/node-api` connection behind this adapter.
   *
   * @internal
   */
  readonly raw: Duckdb.DuckDBConnection
}

/**
 * Opens one native connection and adapts it to the `SqlConnection` contract.
 *
 * @stability unstable
 * @category constructors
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
            reason: classifyError(
              cause,
              "DuckdbClient: Failed to open a connection",
              "connect",
              "connection"
            )
          })
      }),
      (connection) => Effect.sync(() => connection.disconnectSync())
    )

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
      )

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
      runPrepared: (prepared: Duckdb.DuckDBPreparedStatement) => Promise<A>,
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
      )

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
      raw,
      execute(sql, params, transformRows) {
        return Effect.map(run(sql, params), (reader) => readRows(representation, reader, transformRows))
      },
      executeRaw(sql, params) {
        return run(sql, params)
      },
      executeValues(sql, params) {
        return Effect.map(run(sql, params), (reader) => readValues(representation, reader))
      },
      executeValuesUnprepared(sql, params) {
        return Effect.map(runUnprepared(sql, params), (reader) => readValues(representation, reader))
      },
      executeUnprepared(sql, params, transformRows) {
        return Effect.map(runUnprepared(sql, params), (reader) => readRows(representation, reader, transformRows))
      },
      executeStream(sql, params, transformRows) {
        return Stream.unwrap(
          Effect.acquireRelease(
            openStream(sql, params),
            ({ result, streamState }) => releaseStream(raw, result, streamState)
          ).pipe(
            Effect.map(({ result, streamState }) => readStream(result, streamState, representation, transformRows))
          )
        )
      }
    })
  })
