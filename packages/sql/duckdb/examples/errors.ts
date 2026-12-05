import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    // DuckDB reports `<Category> Error:` messages; the driver maps them to a
    // structured `SqlErrorReason` and sets `isRetryable` from the category.
    const recovered = yield* sql`select * from missing_table`.pipe(
      Effect.catchTag("SqlError", (error) =>
        Effect.succeed({
          retryable: error.isRetryable,
          message: error.message
        }))
    )

    return recovered
  })
)
