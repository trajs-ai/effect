/**
 * Streaming contract: chunk boundaries, laziness, early termination,
 * interruption, mid-stream failures and representation choices.
 */
import * as Duckdb from "@duckdb/node-api"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Fiber, Stream } from "effect"
import { assertRows, assertSqlError, withClient } from "./utils.ts"

const chunkSizes = <A, E, R>(stream: Stream.Stream<A, E, R>): Effect.Effect<Array<number>, E, R> =>
  Stream.runCollect(Stream.chunks(stream)).pipe(
    Effect.map((chunks) => Array.from(chunks, (chunk) => chunk.length))
  )

describe("streaming", () => {
  it.effect("delivers range(100000) in DuckDB's 2,048-row chunks", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const sizes = yield* chunkSizes(client`select * from range(100000)`.stream)
        assert.strictEqual(sizes.reduce((sum, size) => sum + size, 0), 100000)
        assert.deepStrictEqual(sizes.slice(0, -1), Array.from({ length: sizes.length - 1 }, () => 2048))
        assert.strictEqual(sizes[sizes.length - 1], 100000 - 2048 * (sizes.length - 1))
        assert.strictEqual(sizes.length, 49)
        assert.deepStrictEqual(yield* chunkSizes(client`select 1 as value where false`.stream), [])
      })
    ))

  it.effect("stops early without materializing and releases the connection", () =>
    withClient((client) =>
      Effect.gen(function*() {
        // 100 million rows cannot be materialized, so taking three proves the
        // stream reads chunk by chunk and closes the native result early.
        const rows = yield* client`select * from range(100000000)`.stream.pipe(Stream.take(3), Stream.runCollect)
        assert.deepStrictEqual(Array.from(rows), [{ range: 0n }, { range: 1n }, { range: 2n }])
        assertRows(yield* client`select 42 as answer`, [{ answer: 42 }])
      })
    ))

  it.effect("does not borrow the connection for a stream that is never run", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const unused = client`select * from range(10)`.stream
        assertRows(yield* client`select 1 as value`, [{ value: 1 }])
        assert.lengthOf(Array.from(yield* unused.pipe(Stream.runCollect)), 10)
      })
    ))

  it.effect("reports a mid-stream engine failure as a SqlError and keeps the connection", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const error = yield* client.unsafe(
          `select case when range = 5000 then error('mid-stream fault') else range end as value from range(10000)`
        ).stream.pipe(Stream.runDrain, Effect.flip)
        assertSqlError(error, { reason: "UnknownError", retryable: false })
        assert.include(String(error.message), "Invalid Input")
        assertRows(yield* client`select 1 as value`, [{ value: 1 }])
      })
    ))

  it.effect("honours the json and raw representations while streaming", () =>
    Effect.gen(function*() {
      const json = yield* withClient(
        (client) => client`select 100::bigint as big`.stream.pipe(Stream.runCollect),
        { resultRepresentation: "json" }
      )
      assert.deepStrictEqual(Array.from(json), [{ big: "100" }])

      const raw = yield* withClient(
        (client) => client`select 1.5::decimal(5, 2) as amount`.stream.pipe(Stream.runCollect),
        { resultRepresentation: "raw" }
      )
      assert.instanceOf((Array.from(raw)[0] as { readonly amount: unknown }).amount, Duckdb.DuckDBDecimalValue)
    }))

  it.live("stops the engine when the consumer fiber is interrupted", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const fiber = yield* Stream.runDrain(client`select * from range(100000000)`.stream).pipe(Effect.forkChild)
        yield* Effect.sleep("100 millis")
        yield* Fiber.interrupt(fiber)
        assertRows(yield* client`select 7 as value`, [{ value: 7 }])
      })
    ))
})
