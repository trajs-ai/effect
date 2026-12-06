/**
 * Transaction contract: commit and rollback, nested join, invalidation,
 * write-conflict retry, read-only connections and connection reuse.
 */
import { DuckdbClient, DuckdbPool } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import type { SqlError } from "effect/sql/SqlError"
import type { TestClient } from "./utils.ts"
import {
  assertRows,
  assertSqlError,
  countRows,
  rawConnection,
  tempDatabase,
  withClient,
  withFileClient
} from "./utils.ts"

const capture = <A, R>(effect: Effect.Effect<A, SqlError, R>): Effect.Effect<SqlError, never, R> =>
  Effect.matchEffect(effect, {
    onFailure: (error) => Effect.succeed(error),
    onSuccess: () => Effect.die("expected the statement to fail")
  })

const seed = Effect.fnUntraced(function*(client: TestClient) {
  yield* client`create table tx (id integer)`
})

describe("transactions", () => {
  it.effect("commits on success, rolls back on failure and releases the connection", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* seed(client)
        yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (1)`
          yield* client`insert into tx values (2)`
        }))
        assertRows(yield* client`select id from tx order by id`, [{ id: 1 }, { id: 2 }])

        const error = yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (3)`
          return yield* Effect.fail("rollback")
        })).pipe(Effect.flip)
        assert.strictEqual(error, "rollback")
        assert.strictEqual(yield* countRows(client, "tx"), 2)
        assertRows(yield* client`select 1 as ok`, [{ ok: 1 }])
      })
    ))

  it.effect("nested transactions join the outer one, and a nested failure rolls it all back", () =>
    withFileClient((client) =>
      Effect.gen(function*() {
        yield* seed(client)
        const outside = yield* Effect.acquireRelease(
          Effect.promise(() => client.instance.connect()),
          (connection) => Effect.sync(() => connection.disconnectSync())
        )

        yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (1)`
          yield* client.withTransaction(client`insert into tx values (2)`)
          // A joined transaction has not committed: another connection cannot see either row yet.
          const seen = yield* Effect.promise(() => outside.runAndReadAll("select count(*)::integer as n from tx"))
          assert.deepStrictEqual(seen.getRowObjectsJS(), [{ n: 0 }])
          return yield* Effect.fail("nested failure")
        })).pipe(Effect.ignore)
        assert.strictEqual(yield* countRows(client, "tx"), 0)

        yield* client.withTransaction(Effect.gen(function*() {
          yield* client`insert into tx values (4)`
          yield* client.withTransaction(client`insert into tx values (5)`)
        }))
        assertRows(yield* client`select id from tx order by id`, [{ id: 4 }, { id: 5 }])
      })
    ))

  it.effect("an error aborts the transaction unless the syntactic policy keeps it usable", () =>
    Effect.gen(function*() {
      yield* withClient((client) =>
        Effect.gen(function*() {
          yield* seed(client)
          const exit = yield* client.withTransaction(Effect.gen(function*() {
            yield* client`insert into tx values (1)`
            const first = yield* capture(client`select * from missing_table`)
            assert.strictEqual(first.reason._tag, "SqlSyntaxError")
            // Catching the error does not recover the transaction.
            const second = yield* capture(client`insert into tx values (2)`)
            assert.match(String(second.message), /aborted/i)
            assert.match(String(second.message), /rollback/i)
            return yield* first
          })).pipe(Effect.exit)
          assert.isTrue(exit._tag === "Failure")
          assert.strictEqual(yield* countRows(client, "tx"), 0)
          assertRows(yield* client`select 1 as ok`, [{ ok: 1 }])
        })
      )

      yield* withClient(
        (client) =>
          Effect.gen(function*() {
            yield* seed(client)
            yield* client.withTransaction(Effect.gen(function*() {
              yield* client`insert into tx values (1)`
              yield* capture(client`select * from missing_table`)
              yield* client`insert into tx values (2)`
            }))
            assertRows(yield* client`select id from tx order by id`, [{ id: 1 }, { id: 2 }])
          }),
        { options: { default_transaction_invalidation_policy: "SYNTACTIC_ERRORS_DO_NOT_INVALIDATE" } }
      )
    }))

  it.effect("reads work on a read-only connection while writes are non-retryable", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      // DuckDB keeps the write lock for the life of the instance, so the file
      // is closed before it is reopened read-only.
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
      assertRows(yield* reader`select id from ro`, [{ id: 1 }])
      const error = yield* reader`insert into ro values (2)`.pipe(Effect.flip)
      assertSqlError(error, { reason: "AuthorizationError", retryable: false, messageIncludes: "read-only" })
    }))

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
        assertSqlError(conflict, { reason: "SerializationError", retryable: true })

        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holder)
        yield* competing.withTransaction(competing`update tx set value = 2 where id = 1`)
        assertRows(yield* client`select value from tx where id = 1`, [{ value: 2 }])
      })
    ))

  it.effect("a pooled statement never joins a transaction leaked by an earlier borrow", () =>
    withClient(
      (client) =>
        Effect.gen(function*() {
          yield* seed(client)
          // A transaction a script leaves open must not be continued by the
          // next borrow; a script that ends it keeps its rows committed.
          for (const script of ["/* tx */ BEGIN; insert into tx values (1)", "select 1; begin"]) {
            yield* client.unsafe(script).unprepared
            assert.strictEqual(yield* countRows(client, "tx"), 0)
          }
          yield* client.unsafe("begin; insert into tx values (2); commit").unprepared
          assert.strictEqual(yield* countRows(client, "tx"), 1)
        }),
      { connectionStrategy: DuckdbPool.pooledConnections(1) }
    ))
})
