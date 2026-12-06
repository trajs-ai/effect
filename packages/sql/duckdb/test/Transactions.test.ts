/**
 * Transaction and concurrency contract for `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * DuckDB provides ACID transactions with snapshot isolation, but has no
 * `SAVEPOINT` and aborts an explicit transaction on any error by default. This
 * suite pins the behavior the driver builds on top of those constraints:
 * commit and rollback through `withTransaction`, nested transactions that join
 * the outer one instead of emitting savepoints, error invalidation, retry of a
 * conflicting writer, and read-only connections.
 *
 * The concurrency cases use two real connections on one file and coordinate
 * them with `Deferred`, so they are deterministic rather than timeout-driven.
 *
 * @since 4.0.0
 */
import { DuckdbClient } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Fiber, Result } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import type { SqlError } from "effect/sql/SqlError"
import * as Tracer from "effect/Tracer"
import type { TestClient } from "./utils.ts"
import { rawConnection, tempDatabase, withClient, withFileClient } from "./utils.ts"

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

const countRows = (client: Pick<TestClient, "unsafe">, table: string) =>
  Effect.map(
    client.unsafe<{ readonly n: number }>(`select count(*)::integer as n from ${table}`),
    (rows) => rows[0].n
  )

/**
 * Runs a statement that must fail and returns its `SqlError`. `Effect.flip`
 * would put the statement's success type in the error channel, which leaks
 * into the surrounding generator's inferred error type.
 */
const captureError = <A, R>(effect: Effect.Effect<A, SqlError, R>): Effect.Effect<SqlError, never, R> =>
  Effect.matchEffect(effect, {
    onFailure: (error) => Effect.succeed(error),
    onSuccess: () => Effect.die("expected the statement to fail")
  })

describe("transactions", () => {
  it.effect("commits on success", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (1)`
          yield* client`insert into tx values (2)`
        }))
        assert.deepStrictEqual(yield* client`select id from tx order by id`, [{ id: 1 }, { id: 2 }])
      })
    ))

  it.effect("rolls back when the body fails", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const error = yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (1)`
          return yield* Effect.fail("rollback")
        })).pipe(Effect.flip)
        assert.strictEqual(error, "rollback")
        assert.strictEqual(yield* countRows(client, "tx"), 0)
        // The connection is released and reusable after the rollback.
        assert.deepStrictEqual(yield* client`select 1 as ok`, [{ ok: 1 }])
      })
    ))

  it.effect("nested withTransaction joins the outer transaction without SAVEPOINT", () =>
    withFileClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const outside = yield* Effect.acquireRelease(
          Effect.promise(() => client.instance.connect()),
          (connection) => Effect.sync(() => connection.disconnectSync())
        )

        const { spans, tracer } = recording()
        yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (1)`
          yield* client.withTransaction(client`insert into tx values (2)`)
          // A joined transaction has not committed anything yet: the second
          // connection sees only the state before the outer BEGIN.
          const seen = yield* Effect.promise(() => outside.runAndReadAll("select count(*)::integer as n from tx"))
          assert.deepStrictEqual(seen.getRowObjectsJS(), [{ n: 0 }])
        })).pipe(Effect.withTracer(tracer))

        assert.deepStrictEqual(yield* client`select id from tx order by id`, [{ id: 1 }, { id: 2 }])

        const operations = spans
          .map((span) => span.attributes.get("db.operation.name"))
          .filter((operation) => operation !== undefined)
        assert.notInclude(operations, "SAVEPOINT")
        for (const span of spans) {
          const text = span.attributes.get("db.query.text")
          if (typeof text === "string") {
            assert.notMatch(text, /savepoint/i)
          }
        }
      })
    ))

  it.effect("a fiber that outlives its transaction fails instead of starting a new one", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const go = yield* Deferred.make<void>()
        const stale = yield* client.withTransaction(Effect.forkDetach(Effect.andThen(
          Deferred.await(go),
          Effect.all([
            Effect.flip(client`insert into tx values (1)`),
            Effect.flip(client.withTransaction(client`insert into tx values (2)`))
          ])
        )))

        yield* Deferred.succeed(go, undefined)
        const [statement, nested] = yield* Fiber.join(stale)
        for (const error of [statement, nested]) {
          assert.deepStrictEqual(
            [error.reason._tag, error.reason.message, error.isRetryable],
            ["UnknownError", "SqlClient: the transaction has already ended", false]
          )
        }

        // Neither write ran, and the connection is usable again.
        assert.strictEqual(yield* countRows(client, "tx"), 0)
        yield* client`insert into tx values (3)`
        assert.deepStrictEqual(yield* client`select id from tx`, [{ id: 3 }])
      })
    ))

  it.effect("a failing nested transaction rolls back the outer transaction", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const error = yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (1)`
          return yield* client.withTransaction(Effect.gen(function*() {
            yield* client`insert into tx values (2)`
            return yield* Effect.fail("nested")
          }))
        })).pipe(Effect.flip)
        assert.strictEqual(error, "nested")
        assert.strictEqual(yield* countRows(client, "tx"), 0)
      })
    ))

  it.effect("an error aborts the transaction and later statements fail until rollback", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const body: Effect.Effect<void, SqlError> = Effect.gen(function*() {
          yield* client`insert into tx values (1)`
          const first = yield* captureError(client`select * from missing_table`)
          assert.strictEqual(first.reason._tag, "SqlSyntaxError")

          // Catching the error does not recover the transaction: the next
          // statement is rejected instead of silently succeeding.
          const second = yield* captureError(client`insert into tx values (2)`)
          assert.match(String(second.message), /aborted/i)
          assert.match(String(second.message), /rollback/i)
          return yield* first
        })
        const exit = yield* Effect.exit(client.withTransaction(body))

        assert.isTrue(Exit.isFailure(exit))
        if (Exit.isFailure(exit)) {
          const found = Cause.findFail(exit.cause)
          assert.isTrue(Result.isSuccess(found))
          if (Result.isSuccess(found)) {
            assert.strictEqual(found.success.error.reason._tag, "SqlSyntaxError")
          }
        }
        assert.strictEqual(yield* countRows(client, "tx"), 0)
        assert.deepStrictEqual(yield* client`select 1 as ok`, [{ ok: 1 }])
      })
    ))

  it.effect("supports explicit BEGIN, ROLLBACK and ABORT", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        yield* client.unsafe("begin")
        yield* client`insert into tx values (1)`
        yield* client.unsafe("rollback")

        yield* client.unsafe("begin")
        yield* client`insert into tx values (2)`
        yield* client.unsafe("abort")

        assert.strictEqual(yield* countRows(client, "tx"), 0)
      })
    ))
})

describe("error invalidation policy", () => {
  it.effect("a syntactic error keeps the transaction usable when configured", () =>
    withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client`create table tx (id integer)`
          yield* client.withTransaction(Effect.gen(function*() {
            yield* client`insert into tx values (1)`
            const error = yield* captureError(client`select * from missing_table`)
            assert.strictEqual(error.reason._tag, "SqlSyntaxError")
            // ALL_ERRORS_INVALIDATE_TRANSACTION (the default) would make this
            // statement fail; with the syntactic policy it still commits.
            yield* client`insert into tx values (2)`
          }))
          assert.deepStrictEqual(yield* client`select id from tx order by id`, [{ id: 1 }, { id: 2 }])
        }),
      { options: { default_transaction_invalidation_policy: "SYNTACTIC_ERRORS_DO_NOT_INVALIDATE" } }
    ))
})

describe("concurrency", () => {
  it.effect("a write conflict is retryable and the retried transaction succeeds", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer primary key, value integer)`
        yield* client`insert into tx values (1, 0)`

        const competing = yield* DuckdbClient.make({ filename: database.filename }).pipe(
          Effect.provide(Reactivity.layer)
        )

        const writing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const holder = yield* client.withTransaction(Effect.gen(function*() {
          yield* client`update tx set value = 1 where id = 1`
          yield* Deferred.succeed(writing, undefined)
          yield* Deferred.await(release)
        })).pipe(Effect.forkChild)

        yield* Deferred.await(writing)

        const conflict = yield* competing.withTransaction(
          competing`update tx set value = 2 where id = 1`
        ).pipe(Effect.flip)
        assert.strictEqual(conflict.reason._tag, "SerializationError")
        assert.isTrue(conflict.isRetryable)

        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)

        // Retrying the whole transaction after the competing commit succeeds.
        yield* competing.withTransaction(competing`update tx set value = 2 where id = 1`)

        assert.deepStrictEqual(yield* client`select value from tx where id = 1`, [{ value: 2 }])
      })
    ))

  it.effect("reads stay available on a second connection while a transaction holds the write lock", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer, value integer)`
        yield* client`insert into tx values (1, 0)`
        const reader = yield* DuckdbClient.make({ filename: database.filename }).pipe(
          Effect.provide(Reactivity.layer)
        )
        yield* client.withTransaction(Effect.gen(function*() {
          yield* client`update tx set value = 1 where id = 1`
          assert.deepStrictEqual(yield* reader`select value from tx where id = 1`, [{ value: 0 }])
        }))
        assert.deepStrictEqual(yield* reader`select value from tx where id = 1`, [{ value: 1 }])
      })
    ))
})

describe("read-only connections", () => {
  it.effect("reads work and writes are rejected with an AuthorizationError", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      yield* Effect.scoped(
        Effect.gen(function*() {
          const writer = yield* rawConnection(database.filename)
          yield* Effect.promise(() => writer.run("create table ro (id integer)"))
          yield* Effect.promise(() => writer.run("insert into ro values (1)"))
        })
      )

      const reader = yield* DuckdbClient.make({ filename: database.filename, readOnly: true }).pipe(
        Effect.provide(Reactivity.layer)
      )

      assert.deepStrictEqual(yield* reader`select id from ro`, [{ id: 1 }])
      const error = yield* reader`insert into ro values (2)`.pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "AuthorizationError")
      assert.isFalse(error.isRetryable)
      assert.match(String(error.message), /read-only/i)
    }))
})

describe("multi-statement semantics", () => {
  it.effect("a multi-statement script is atomic only inside withTransaction", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const failing = "insert into tx values (1); insert into tx values (2); select * from missing_table"

        // Outside a transaction each statement autocommits, so the first two
        // remain even though the script fails.
        yield* client.unsafe(failing).unprepared.pipe(Effect.flip)
        assert.strictEqual(yield* countRows(client, "tx"), 2)

        // Inside a transaction the failing script invalidates the transaction
        // and withTransaction rolls all of it back.
        yield* client.withTransaction(
          client.unsafe("insert into tx values (3); insert into tx values (4); select * from missing_table")
            .unprepared
        ).pipe(Effect.flip)

        assert.deepStrictEqual(yield* client`select id from tx order by id`, [{ id: 1 }, { id: 2 }])
      })
    ))

  it.effect("a script that commits leaves the connection outside its transaction", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`

        // The script opens and commits its own transaction. The connection it
        // was leased to must not be treated as still inside one.
        yield* client.unsafe("BEGIN; insert into tx values (1); COMMIT").unprepared

        const reader = yield* DuckdbClient.make({ filename: database.filename }).pipe(
          Effect.provide(Reactivity.layer)
        )
        assert.deepStrictEqual(yield* reader`select id from tx`, [{ id: 1 }])

        // Reuse starts a new top-level transaction normally.
        yield* client.withTransaction(client`insert into tx values (2)`)
        assert.deepStrictEqual(yield* client`select id from tx order by id`, [{ id: 1 }, { id: 2 }])
      })
    ))
})
