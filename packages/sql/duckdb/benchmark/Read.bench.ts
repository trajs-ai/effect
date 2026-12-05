/**
 * Read-path harness for parameterized statements.
 *
 * **Details**
 *
 * Every row of this benchmark executes one compiled `select` with a bound
 * parameter through `DuckdbClient`, on both the materialized and the streaming
 * member. It exists because that path used to parse and plan each statement
 * twice — once to read the placeholder types and once inside the driver — and
 * a regression back to two prepares is easy to miss in correctness tests.
 *
 * This is a measurement harness, not a gate: results depend on the machine, so
 * CI runs it with `continue-on-error`. Compare runs from the same machine and
 * the same Node version.
 *
 * Run with `pnpm bench:duckdb` from the repository root.
 *
 * @since 4.0.0
 */
import { DuckdbClient } from "@effect/sql-duckdb"
import { test } from "@effect/vitest"
import { Effect, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

const QUERIES = 1_000

// Each iteration runs 1,000 queries, so bound tinybench's cycle count instead
// of letting it fill a whole second with iterations.
const runOptions = { iterations: 5, time: 0, warmupIterations: 1, warmupTime: 0 } as const

test("DuckDB parameterized read path", async ({ bench }) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const client = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))
        const values = Array.from({ length: QUERIES }, (_, index) => index)

        yield* Effect.promise(() =>
          bench(`materialized: ${QUERIES} parameterized selects`, async () => {
            await Effect.runPromise(
              Effect.forEach(values, (value) => client`select ${value} as value`, {
                concurrency: 1,
                discard: true
              })
            )
          }).run(runOptions)
        )

        yield* Effect.promise(() =>
          bench(`streamed: ${QUERIES} parameterized selects`, async () => {
            await Effect.runPromise(
              Effect.forEach(
                values,
                (value) => client`select ${value} as value`.stream.pipe(Stream.runDrain),
                { concurrency: 1, discard: true }
              )
            )
          }).run(runOptions)
        )
      })
    )
  )
})
