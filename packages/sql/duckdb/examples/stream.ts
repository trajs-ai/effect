import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    // `.stream` reads one native chunk (2,048 rows) per pull, so a large result
    // never has to fit in memory. `Stream.take` stops early and releases the
    // connection; the remaining rows are never computed.
    const firstThree = yield* sql<{ readonly id: number }>`select range as id from range(100000)`.stream.pipe(
      Stream.take(3),
      Stream.runCollect
    )

    // Consume the whole result when every row is needed.
    const count = yield* sql<{ readonly n: number }>`select count(*)::integer as n from range(100000)`.stream.pipe(
      Stream.runCount
    )

    return { firstThree: Array.from(firstThree), count }
  })
)
