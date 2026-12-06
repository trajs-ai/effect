/**
 * Integration coverage for the Appender wrapper.
 *
 * **Details**
 *
 * The cases cover the full writable type matrix, flush visibility, scope
 * cleanup, and the constraint that an unread streaming result blocks appends —
 * which must surface as a clear error rather than a silently dropped batch.
 *
 * @since 4.0.0
 */
import type { DuckDBConnection } from "@duckdb/node-api"
import { DuckdbClient, DuckdbPool } from "@effect/sql-duckdb"
import type { DuckdbAppender } from "@effect/sql-duckdb/DuckdbAppender"
import { DuckdbAppenderError } from "@effect/sql-duckdb/DuckdbAppender"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import * as Cause from "effect/Cause"
import * as Tracer from "effect/Tracer"
import * as Appender from "../src/internal/appender.ts"
import { assertRows, withClient, withRawConnection } from "./utils.ts"

const asError = (cause: unknown): DuckdbAppenderError => {
  if (cause instanceof DuckdbAppenderError) return cause
  throw cause
}

const selectRows = (connection: DuckDBConnection, sql: string) =>
  Effect.promise(async () => (await connection.runAndReadAll(sql)).getRowObjectsJS())

describe("DuckdbAppender", () => {
  it.effect("appends every supported primitive and nested type", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create type mood as enum ('sad', 'ok', 'happy')`
        yield* client`create table all_types (
          b boolean,
          ti tinyint,
          si smallint,
          i integer,
          bi bigint,
          f float,
          d double,
          dec decimal(10, 2),
          v varchar,
          blob blob,
          dt date,
          tm time,
          ts timestamp,
          uid uuid,
          mood mood,
          tags varchar[],
          info struct(n integer, s varchar),
          attrs map(varchar, integer),
          bits bit,
          span interval
        )`
        const appender = yield* Appender.fromInstance(client.instance, "all_types")
        assert.strictEqual(appender.columnCount, 20)
        yield* appender.append([
          true,
          1,
          2,
          3,
          4n,
          1.5,
          2.5,
          "123.45",
          "hello",
          new Uint8Array([1, 2, 3]),
          new Date(Date.UTC(2026, 0, 2)),
          "12:34:56",
          new Date(Date.UTC(2026, 0, 2, 3, 4, 5)),
          "0f8fad5b-d9cb-469f-a165-70867728950e",
          "happy",
          ["a", "b"],
          { n: 7, s: "seven" },
          new Map([["a", 1], ["b", 2]]),
          "101",
          { months: 1, days: 2, micros: 3_000_000n }
        ])
        assert.strictEqual(yield* appender.flush, 1)

        assertRows(
          yield* client`select
            b,
            ti,
            si,
            i,
            bi,
            f,
            d,
            dec::varchar as dec,
            v,
            blob,
            dt::varchar as dt,
            tm::varchar as tm,
            strftime(ts, '%Y-%m-%d %H:%M:%S') as ts,
            uid::varchar as uid,
            mood::varchar as mood,
            tags,
            info,
            attrs,
            bits::varchar as bits,
            span::varchar as span
          from all_types`,
          [{
            b: true,
            ti: 1,
            si: 2,
            i: 3,
            bi: 4n,
            f: 1.5,
            d: 2.5,
            dec: "123.45",
            v: "hello",
            blob: new Uint8Array([1, 2, 3]),
            dt: "2026-01-02",
            tm: "12:34:56",
            ts: "2026-01-02 03:04:05",
            uid: "0f8fad5b-d9cb-469f-a165-70867728950e",
            mood: "happy",
            tags: ["a", "b"],
            info: { n: 7, s: "seven" },
            attrs: [{ key: "a", value: 1 }, { key: "b", value: 2 }],
            bits: "101",
            span: "1 month 2 days 00:00:03"
          }]
        )
      })
    ), 30_000)

  it.effect("buffers rows until flush and reports the flushed count", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer)`
        const appender = yield* Appender.fromInstance(client.instance, "t")
        yield* appender.append([1])
        yield* appender.append([2])
        assert.strictEqual(appender.pendingRows(), 2)
        assertRows(yield* client`select id from t order by id`, [])
        assert.strictEqual(yield* appender.flush, 2)
        assert.strictEqual(appender.pendingRows(), 0)
        assertRows(yield* client`select id from t order by id`, [{ id: 1 }, { id: 2 }])
      })
    ))

  it.effect("flushes buffered rows when the scope closes", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer)`
        yield* Effect.scoped(
          Effect.gen(function*() {
            const appender = yield* Appender.fromInstance(client.instance, "t")
            yield* appender.append([1])
            yield* appender.append([2])
          })
        )
        assertRows(yield* client`select id from t order by id`, [{ id: 1 }, { id: 2 }])
      })
    ))

  it.effect("appends undefined as the column default and null as NULL", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer, label varchar default 'default')`
        const appender = yield* Appender.fromInstance(client.instance, "t")
        yield* appender.append([1, undefined])
        yield* appender.append([2, null])
        yield* appender.flush
        assertRows(
          yield* client`select id, label from t order by id`,
          [{ id: 1, label: "default" }, { id: 2, label: null }]
        )
      })
    ))

  it.effect("rejects a row with the wrong column count without dropping buffered rows", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer, name varchar)`
        const appender = yield* Appender.fromInstance(client.instance, "t")
        yield* appender.append([1, "Ada"])
        const error = yield* appender.append([2]).pipe(Effect.flip)
        assert.strictEqual(asError(error).reason, "ColumnCount")
        assert.strictEqual(asError(error).pendingRows, 1)
        assert.isFalse(asError(error).rowsLost)
        yield* appender.flush
        assertRows(yield* client`select id, name from t`, [{ id: 1, name: "Ada" }])
      })
    ))

  it.effect("fails with OpenResult when a streaming result is unread and reports discarded rows", () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        yield* Effect.promise(() => connection.run(`create table t (id integer)`))
        yield* Effect.promise(() => connection.run(`create table big as select range as id from range(100000)`))
        const result = yield* Effect.promise(() => connection.stream("select * from big"))
        const appender = yield* Appender.makeAppender(connection, "t")
        yield* appender.append([1])
        yield* appender.append([2])
        assert.strictEqual(appender.pendingRows(), 2)

        const error = asError(yield* appender.flush.pipe(Effect.flip))
        assert.strictEqual(error.reason, "OpenResult")
        assert.strictEqual(error.pendingRows, 2)
        assert.isTrue(error.rowsLost)
        assert.include(error.message, "unread streaming result")
        assert.strictEqual(appender.pendingRows(), 0)

        result.closeSync()
        yield* appender.append([3])
        assert.strictEqual(yield* appender.flush, 1)
        assertRows(yield* selectRows(connection, "select id from t order by id"), [{ id: 3 }])
      })
    ))

  it.effect("recovers after a rejected value and keeps rows appended before it", () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        yield* Effect.promise(() => connection.run(`create table t (id integer)`))
        const appender = yield* Appender.makeAppender(connection, "t")
        yield* appender.append([1])
        const error = asError(yield* appender.append(["not an integer"]).pipe(Effect.flip))
        assert.strictEqual(error.reason, "InvalidValue")
        assert.isFalse(error.rowsLost)
        yield* appender.append([2])
        yield* appender.flush
        assertRows(yield* selectRows(connection, "select id from t order by id"), [
          { id: 1 },
          { id: 2 }
        ])
      })
    ))

  it.effect("appendAll appends a batch and returns the accepted count", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer)`
        const appender = yield* Appender.fromInstance(client.instance, "t")
        const appended = yield* appender.appendAll([[1], [2], [3]])
        assert.strictEqual(appended, 3)
        yield* appender.flush
        assertRows(yield* client`select id from t order by id`, [{ id: 1 }, { id: 2 }, { id: 3 }])
      })
    ))

  it.effect("closes idempotently", () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        yield* Effect.promise(() => connection.run(`create table t (id integer)`))
        const appender = yield* Appender.makeAppender(connection, "t")
        yield* appender.close
        yield* appender.close
        const error = asError(yield* appender.append([1]).pipe(Effect.flip))
        assert.strictEqual(error.reason, "Closed")
      })
    ))

  it.effect("closes the appender when the withAppender callback returns", () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        yield* Effect.promise(() => connection.run(`create table t (id integer)`))
        let captured: DuckdbAppender | undefined
        yield* Appender.withAppender(connection, "t", (appender) =>
          Effect.sync(() => {
            captured = appender
          }))
        const error = asError(yield* captured!.flush.pipe(Effect.flip))
        assert.strictEqual(error.reason, "Closed")
      })
    ))
})

const recording = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

describe("DuckdbClient.withAppender", () => {
  it.effect("leases a connection from the configured strategy and releases it", () =>
    withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client`create table t (id integer)`
          yield* client.withAppender("t", (appender) =>
            Effect.gen(function*() {
              yield* appender.appendAll([[1], [2]])
              yield* appender.flush
            }))
          // The pool has a single connection: this query only runs if the
          // appender returned its lease.
          assertRows(yield* client`select id from t order by id`, [{ id: 1 }, { id: 2 }])
        }),
      { connectionStrategy: DuckdbPool.pooledConnections(1) }
    ))

  it.effect("commits appended rows with the surrounding transaction", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer)`
        yield* client.withTransaction(
          client.withAppender("t", (appender) => appender.append([1]))
        )
        assertRows(yield* client`select id from t`, [{ id: 1 }])
      })
    ))

  it.effect("rolls back appended rows when the transaction fails", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer)`
        const exit = yield* client.withTransaction(
          Effect.gen(function*() {
            yield* client.withAppender("t", (appender) =>
              Effect.gen(function*() {
                yield* appender.appendAll([[1], [2]])
                yield* appender.flush
              }))
            return yield* Effect.fail(new Error("rollback"))
          })
        ).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        // A defect would mean the appender path threw instead of failing with
        // the transaction, making the rollback assertion below vacuous.
        assert.isFalse(Cause.hasDies(exit.cause), "withAppender must fail through the effect, not a defect")
        assertRows(yield* client`select id from t`, [])
      })
    ))

  it.effect("records an appender span naming the target table", () => {
    const { spans, tracer } = recording()
    return withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer)`
        yield* client.withAppender("t", (appender) => appender.append([1]))
        const span = spans.find((candidate) => candidate.name === "duckdb.appender")
        assert.ok(span, "expected an appender span")
        assert.strictEqual(span.attributes.get("db.system.name"), "duckdb")
        assert.strictEqual(span.attributes.get("db.namespace"), ":memory:")
        assert.strictEqual(span.attributes.get("db.collection.name"), "t")
      })
    ).pipe(Effect.withTracer(tracer))
  })
})
