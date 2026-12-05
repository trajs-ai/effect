/**
 * Integration coverage for the execution members of `ConnectionImpl`.
 *
 * **Details**
 *
 * The streaming path is the one that cannot be faked: DuckDB hands rows out in
 * chunks of 2,048 and a streaming result blocks its connection until it is
 * read to the end or closed. These cases lock those two facts plus the
 * behavior every other execution member owes after it returns: the connection
 * is usable again, and no result is left open.
 *
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import { assert, it } from "@effect/vitest"
import { Effect, Fiber, Option, Stream } from "effect"
import * as Tracer from "effect/Tracer"
import { assertRows, assertSqlError, sqlErrorCauseMessage, withClient } from "../utils/index.ts"

/**
 * Collects the number of rows in each emitted chunk without retaining the
 * rows, which is what keeps the 100k case memory-flat.
 */
const chunkSizes = <A, E, R>(stream: Stream.Stream<A, E, R>): Effect.Effect<Array<number>, E, R> =>
  Stream.runCollect(Stream.chunks(stream)).pipe(
    Effect.map((chunks) => Array.from(chunks, (chunk) => chunk.length))
  )

it.effect("streams range(100000) in DuckDB's 2,048-row chunks", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const sizes = yield* chunkSizes(client`select * from range(100000)`.stream)
      const total = sizes.reduce((sum, size) => sum + size, 0)

      assert.strictEqual(total, 100000, "stream must deliver every row")
      assert.isAbove(sizes.length, 1, "the result must be split into chunks, not materialized in one array")
      assert.deepStrictEqual(
        sizes.slice(0, -1),
        Array.from({ length: sizes.length - 1 }, () => 2048),
        "every chunk except the last is 2,048 rows"
      )
      assert.strictEqual(
        sizes[sizes.length - 1],
        100000 - 2048 * (sizes.length - 1),
        "the last chunk holds the remainder"
      )
      assert.strictEqual(sizes.length, 49, "100,000 rows is 48 full chunks and a 1,696-row tail")
    })
  ))

it.effect("keeps heap flat while streaming one million rows", () =>
  withClient((client) =>
    Effect.gen(function*() {
      // Warm up so one-time compilation is not attributed to the stream.
      yield* client`select * from range(1000)`.stream.pipe(Stream.runDrain)
      const before = process.memoryUsage().heapUsed
      let peak = before
      let rows = 0
      yield* client`select * from range(1000000)`.stream.pipe(
        Stream.chunks,
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            rows += chunk.length
            peak = Math.max(peak, process.memoryUsage().heapUsed)
          })
        )
      )
      assert.strictEqual(rows, 1000000)
      // One million row objects retained at once exceed this by a wide margin;
      // a chunk-at-a-time reader stays far below it.
      assert.isBelow(peak - before, 64 * 1024 * 1024, `stream retained too much heap: ${peak - before} bytes`)
    })
  ))

it.live("starts emitting before the whole result is read", () =>
  withClient((client) =>
    Effect.gen(function*() {
      // range(100000000) cannot be materialized in the test timeout; a stream
      // that reads first and emits later never reaches the assertion.
      const first = yield* client`select * from range(100000000)`.stream.pipe(
        Stream.runHead,
        Effect.timeout("5 seconds")
      )
      assert.deepStrictEqual(first, Option.some({ range: 0n }))
      // The same serialized connection is usable after the early stop.
      assertRows(yield* client`select 1 as value`, [{ value: 1 }])
    })
  ))

it.effect("releases the connection when a stream stops early", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const rows = yield* client`select * from range(100000)`.stream.pipe(
        Stream.take(3),
        Stream.runCollect
      )
      assert.deepStrictEqual(Array.from(rows), [{ range: 0n }, { range: 1n }, { range: 2n }])
      // A streaming result that was not read to the end would otherwise leave
      // the connection blocked with a `Resource In Use Error`.
      assertRows(yield* client`select 42 as answer`, [{ answer: 42 }])
    })
  ))

it.live("keeps the connection usable when a large stream stops after one row", () =>
  withClient((client) =>
    Effect.gen(function*() {
      // 100 million rows cannot be materialized, so stopping after the first
      // row leaves the native streaming result unread. The finalizer must stop
      // the engine and close the result or the serialized connection stays
      // blocked with `Resource In Use Error`.
      const first = yield* client`select * from range(100000000)`.stream.pipe(
        Stream.take(1),
        Stream.runCollect
      )
      assert.deepStrictEqual(Array.from(first), [{ range: 0n }])
      assertRows(yield* client`select 123 as value`, [{ value: 123 }])
    })
  ))

it.effect("does not acquire a connection for a stream that is never run", () =>
  withClient((client) =>
    Effect.gen(function*() {
      // Constructing the stream is lazy: it must not borrow the single
      // serialized connection until it is consumed.
      const unused = client`select * from range(10)`.stream
      assertRows(yield* client`select 1 as value`, [{ value: 1 }])
      assertRows(
        yield* unused.pipe(Stream.runCollect).pipe(Effect.map(Array.from)),
        Array.from({ length: 10 }, (_, index) => ({
          range: BigInt(index)
        }))
      )
    })
  ))

it.live("stops the query when the consumer fiber is interrupted", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const fiber = yield* Stream.runDrain(
        client`select * from range(100000000)`.stream
      ).pipe(Effect.forkChild)
      yield* Effect.sleep("100 millis")
      yield* Fiber.interrupt(fiber)
      assertRows(yield* client`select 7 as value`, [{ value: 7 }])
    })
  ))

it.effect("maps a mid-stream engine failure to a SqlError", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client.unsafe(
        `select case when range = 5000 then error('mid-stream fault') else range end as value from range(10000)`
      ).stream.pipe(Stream.runDrain, Effect.flip)
      assertSqlError(error, { reason: "UnknownError", retryable: false })
      assert.include(sqlErrorCauseMessage(error), "Invalid Input Error")
      // The connection survives the failed stream.
      assertRows(yield* client`select 1 as value`, [{ value: 1 }])
    })
  ))

it.effect("applies result-name transforms and deduplicates streamed columns", () =>
  withClient(
    (client) =>
      Effect.gen(function*() {
        const rows = yield* client`select 1 as first_name, 2 as first_name`.stream.pipe(Stream.runCollect)
        assert.deepStrictEqual(Array.from(rows), [{ firstName: 1, "first_name:1": 2 }])
      }),
    { transformResultNames: (name) => name === "first_name" ? "firstName" : name }
  ))

it.effect("streams an empty result without emitting a chunk", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const sizes = yield* chunkSizes(client`select 1 as value where false`.stream)
      assert.deepStrictEqual(sizes, [])
      assertRows(yield* client`select 1 as value`, [{ value: 1 }])
    })
  ))

it.effect("honours the json representation while streaming", () =>
  withClient(
    (client) =>
      Effect.gen(function*() {
        const rows = yield* client`select 100::bigint as big`.stream.pipe(Stream.runCollect)
        assert.deepStrictEqual(Array.from(rows), [{ big: "100" }])
      }),
    { resultRepresentation: "json" }
  ))

it.effect("honours the raw representation while streaming", () =>
  withClient(
    (client) =>
      Effect.gen(function*() {
        const rows = yield* client`select 1.5::decimal(5, 2) as amount`.stream.pipe(Stream.runCollect)
        const [row] = Array.from(rows) as Array<{ readonly amount: unknown }>
        assert.instanceOf(row.amount, Duckdb.DuckDBDecimalValue)
      }),
    { resultRepresentation: "raw" }
  ))

it.effect("exposes value arrays, native results and the unprepared path", () =>
  withClient((client) =>
    Effect.gen(function*() {
      assert.deepStrictEqual(yield* client`select 1 as a, ${"x"} as b`.values, [[1, "x"]])
      assert.deepStrictEqual(yield* client.unsafe("select 2 as a, 'y' as b").valuesUnprepared, [[2, "y"]])
      assertRows(yield* client.unsafe("select 3 as a").unprepared, [{ a: 3 }])

      const raw = (yield* client`select 4 as a`.raw) as Duckdb.DuckDBResultReader
      assert.deepStrictEqual(raw.getRowObjectsJS(), [{ a: 4 }])
      raw.closeSync()

      // Every path above released the connection.
      assertRows(yield* client`select 5 as a`, [{ a: 5 }])
    })
  ))

it.effect("records the stream span with the compiled SQL and method", () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return withClient((client) =>
    Effect.gen(function*() {
      yield* client`select ${1} as value`.stream.pipe(Stream.runDrain)
      const span = spans.find((span) => span.attributes.get("effect.sql.method") === "executeStream")
      assert.ok(span, "expected a span for the streaming execution")
      assert.strictEqual(span.attributes.get("db.query.text"), "select ? as value")
      assert.strictEqual(span.attributes.get("db.system.name"), "duckdb")
    })
  ).pipe(Effect.withTracer(tracer))
})
