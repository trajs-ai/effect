import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { DuckdbCodecError } from "../DuckdbTypeCodec.ts"
import { classifyError } from "./classify.ts"

/** @internal */
export const withInterrupt = <A>(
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
                : classifyError(cause, message, operation)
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
