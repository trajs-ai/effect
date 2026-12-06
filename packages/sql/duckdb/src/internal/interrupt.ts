/**
 * The interruption contract for statements run on a DuckDB connection.
 *
 * **Details**
 *
 * A native statement keeps running on DuckDB's worker threads after the Effect
 * fiber that started it is interrupted, so the fiber would return while the
 * connection stayed busy. {@link withInterrupt} runs the native promise as an
 * Effect and calls `interrupt` on the connection when the fiber is
 * interrupted before the promise settled. Native failures are classified the
 * same way as every other statement failure; a codec failure is reported as
 * `UnknownError` so the driver's own message survives.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { DuckdbCodecError } from "../DuckdbTypeCodec.ts"
import { classifyError } from "./classify.ts"

/**
 * Runs `run` and maps its outcome to `SqlError`, interrupting the engine when
 * the fiber is interrupted first.
 *
 * `message` is the driver-facing sentence for a classified failure and
 * `operation` names the step for the `SqlError` reason.
 *
 * @internal
 * @since 4.0.0
 */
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
