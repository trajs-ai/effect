import * as Effect from "effect/Effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"

/** @internal */
export interface DuckdbStatementRunner {
  readonly unsafe: <A extends object>(
    sql: string,
    params?: ReadonlyArray<unknown> | undefined
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>
}

/** @internal */
export interface DuckdbCompiledStatement {
  readonly sql: string
  readonly params: ReadonlyArray<unknown>
}

/** @internal */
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
