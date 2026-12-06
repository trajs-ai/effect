/**
 * Shared "compile then execute" step for DuckDB statement builders.
 *
 * **Details**
 *
 * `DuckdbClient.insertQuery` and `DuckdbCopy.copyFrom` both compile a statement
 * synchronously and then run it through the client. Compilation failures are
 * not `SqlError`s, so they are wrapped as `UnknownError` with the operation
 * name; execution failures already arrive as `SqlError` from `client.unsafe`.
 *
 * @since 4.0.0
 */
import * as Effect from "effect/Effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"

/**
 * The part of a SQL client that {@link compileAndRun} needs: running an
 * already compiled statement. A `DuckdbClient` and a generic `SqlClient` both
 * satisfy it, so the write helpers do not have to widen their client parameter
 * just to reach `unsafe`.
 *
 * @internal
 * @since 4.0.0
 */
export interface DuckdbStatementRunner {
  readonly unsafe: <A extends object>(
    sql: string,
    params?: ReadonlyArray<unknown> | undefined
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>
}

/**
 * A SQL statement with its bind parameters.
 *
 * @internal
 * @since 4.0.0
 */
export interface DuckdbCompiledStatement {
  readonly sql: string
  readonly params: ReadonlyArray<unknown>
}

/**
 * Compiles a statement and runs it on `client`, mapping a synchronous compile
 * failure to a `SqlError` with `operation` as the failing step.
 *
 * @internal
 * @since 4.0.0
 */
export const compileAndRun = <A extends object = Readonly<Record<string, unknown>>>(
  client: DuckdbStatementRunner,
  operation: string,
  compile: () => DuckdbCompiledStatement
): Effect.Effect<ReadonlyArray<A>, SqlError> =>
  Effect.try({
    try: compile,
    catch: (cause) =>
      new SqlError({
        reason: new UnknownError({
          message: cause instanceof Error ? cause.message : String(cause),
          operation,
          cause
        })
      })
  }).pipe(Effect.flatMap((query) => client.unsafe<A>(query.sql, query.params)))
