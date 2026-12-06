import * as Duckdb from "@duckdb/node-api"
import { DuckdbClient, DuckdbPool } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Layer } from "effect"
import { Reactivity } from "effect/reactivity"
import type * as Client from "effect/sql/SqlClient"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DuckdbConnection } from "../src/internal/connection.ts"
import { rawInstance, withClient } from "./utils.ts"

const makeClient = (options: DuckdbClient.DuckdbClientConfig = {}) =>
  DuckdbClient.make({ filename: ":memory:", ...options }).pipe(Effect.provide(Reactivity.layer))

const withTempDir = <A, E, R>(f: (directory: string) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "effect-duckdb-"))),
    f,
    (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true }))
  )

const databaseNames = (sql: Client.Base) =>
  sql.unsafe<{ readonly database_name: string }>("SELECT database_name FROM duckdb_databases()").pipe(
    Effect.map((rows) => rows.map((row) => row.database_name))
  )

describe("Client", () => {
  it.effect("runs a select statement", () =>
    Effect.gen(function*() {
      const sql = yield* makeClient()
      assert.deepStrictEqual(yield* sql`select 1 as ok`, [{ ok: 1 }])
    }))

  it.effect("maps a failing open to a ConnectionError", () =>
    withTempDir((directory) =>
      Effect.gen(function*() {
        const error = yield* DuckdbClient.make({
          filename: join(directory, "missing", "db.duckdb")
        }).pipe(
          Effect.provide(Reactivity.layer),
          Effect.flip
        )
        assert.strictEqual(error._tag, "SqlError")
        assert.strictEqual(error.reason._tag, "ConnectionError")
      })
    ))

  it.effect("skips the startup ping when disabled", () =>
    Effect.gen(function*() {
      const sql = yield* makeClient({ disableInitialPing: true })
      assert.deepStrictEqual(yield* sql`select 1 as ok`, [{ ok: 1 }])
    }))

  it.effect("commits and rolls back transactions", () =>
    Effect.gen(function*() {
      const sql = yield* makeClient()
      yield* sql`create table test (value integer)`

      yield* sql.withTransaction(sql`insert into test values (1)`)
      assert.deepStrictEqual(yield* sql`select value from test`, [{ value: 1 }])

      const error = yield* sql.withTransaction(
        Effect.gen(function*() {
          yield* sql`insert into test values (2)`
          return yield* Effect.fail("rollback")
        })
      ).pipe(Effect.flip)
      assert.strictEqual(error, "rollback")
      assert.deepStrictEqual(yield* sql`select value from test`, [{ value: 1 }])
    }))

  it.effect("applies query and result name transforms", () =>
    Effect.gen(function*() {
      const sql = yield* makeClient({
        transformQueryNames: (name) => name === "firstName" ? "first_name" : name,
        transformResultNames: (name) => name === "first_name" ? "firstName" : name
      })
      yield* sql`create table test (first_name text)`
      yield* sql`insert into test (first_name) values (${"John"})`
      assert.deepStrictEqual(yield* sql`select ${sql("firstName")} from test`, [{ firstName: "John" }])
    }))

  it.effect("leases connections from a pool", () =>
    Effect.gen(function*() {
      const sql = yield* makeClient({ connectionStrategy: DuckdbPool.pooledConnections(2) })
      const results = yield* Effect.forEach(
        [1, 2, 3, 4],
        (value) => sql`select ${value} as value`,
        { concurrency: "unbounded" }
      )
      assert.deepStrictEqual(results.map((rows) => rows[0]), [
        { value: 1 },
        { value: 2 },
        { value: 3 },
        { value: 4 }
      ])
    }))

  it.effect("reports an invalid pool size on the typed error channel", () =>
    Effect.gen(function*() {
      for (const size of [0, -1, 1.5, Number.NaN]) {
        const error = yield* withClient(
          (client) => Effect.asVoid(client`select 1 as value`),
          { connectionStrategy: DuckdbPool.pooledConnections(size) }
        ).pipe(Effect.flip)
        assert.strictEqual(error._tag, "SqlError")
        assert.strictEqual(error.reason._tag, "UnknownError")
        assert.include((error.reason as { readonly message: string }).message, "pool size must be a positive integer")
        assert.isFalse((error.reason as { readonly isRetryable: boolean }).isRetryable)
      }
    }))

  it.effect("does not surface the core connection-poison message", () =>
    Effect.gen(function*() {
      const instance = yield* rawInstance()
      const provider = yield* DuckdbPool.serializedConnections(instance)
      const onCommitFailure = provider.onCommitFailure
      if (onCommitFailure === undefined) {
        return yield* Effect.die("serializedConnections must provide onCommitFailure")
      }
      // The serialized strategy holds its only permit for the connection's
      // scope, so the poisoning happens inside a nested scope that ends before
      // the next lease is attempted.
      yield* Effect.scoped(
        Effect.gen(function*() {
          const connection = (yield* provider.acquirer) as DuckdbConnection
          // A disconnected connection makes both the cleanup ROLLBACK and the
          // retry that gates the next lease fail, which is what poisons it.
          connection.raw.disconnectSync()
          yield* Effect.ignore(onCommitFailure(connection))
        })
      )
      const error = yield* Effect.flip(provider.acquirer)
      const message = (error.reason as { readonly message?: string }).message ?? ""
      assert.include(message, "DuckdbClient:")
      assert.isFalse(message.includes("SQLite"), `the user must not see the core SQLite brand: ${message}`)
    }))

  it.effect("reuses one instance per path and closes it when the client ends", () =>
    Effect.gen(function*() {
      yield* withTempDir((directory) =>
        Effect.gen(function*() {
          const filename = join(directory, "main.duckdb")
          const side = join(directory, "side.duckdb")

          yield* Effect.scoped(
            Effect.gen(function*() {
              const firstLayer = yield* Layer.build(DuckdbClient.layer({ filename }))
              const first = Context.get(firstLayer, DuckdbClient.DuckdbClient)
              yield* first.unsafe(`ATTACH '${side}' AS side_db`)

              // A second layer for the same path shares the instance, so it
              // sees the database attached through the first one.
              const secondLayer = yield* Layer.build(DuckdbClient.layer({ filename }))
              const second = Context.get(secondLayer, DuckdbClient.DuckdbClient)
              assert.isTrue((yield* databaseNames(second)).includes("side_db"))
            })
          )

          // Both clients are closed: the instance was destroyed and a new one
          // starts without the previously attached database.
          yield* Effect.scoped(
            Effect.gen(function*() {
              const sql = yield* makeClient({ filename })
              assert.isFalse((yield* databaseNames(sql)).includes("side_db"))
            })
          )
        })
      )
    }))

  it.effect("keeps the shared instance open while another client for the same path holds it", () =>
    withTempDir((directory) =>
      Effect.gen(function*() {
        const filename = join(directory, "shared.duckdb")
        const holder = yield* makeClient({ filename })

        yield* Effect.scoped(
          Effect.gen(function*() {
            const other = yield* makeClient({ filename })
            yield* other`create table shared (value integer)`
            yield* other`insert into shared values (1)`
          })
        )

        // The first client is closed, so the instance must still be alive:
        // the row written through the other client is readable, which would
        // be impossible against a closed instance.
        assert.deepStrictEqual(yield* holder`select value from shared`, [{ value: 1 }])
      })
    ))

  it.effect("rejects a second client for the same path with different instance options", () =>
    withTempDir((directory) =>
      Effect.gen(function*() {
        const filename = join(directory, "conflict.duckdb")
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* makeClient({ filename, threads: 2 })
            const error = yield* makeClient({ filename, threads: 3 }).pipe(Effect.flip)
            assert.strictEqual(error._tag, "SqlError")
            assert.strictEqual(error.reason._tag, "UnknownError")
            assert.isFalse(error.isRetryable)
            assert.include(error.message, "threads")
            assert.include(error.message, "\"2\"")
            assert.include(error.message, "\"3\"")
          })
        )
      })
    ))

  it.effect("opens a path with different options once the previous client closed", () =>
    withTempDir((directory) =>
      Effect.gen(function*() {
        const filename = join(directory, "reopen.duckdb")
        yield* Effect.scoped(
          Effect.gen(function*() {
            const first = yield* makeClient({ filename, threads: 2 })
            yield* first`create table reopened (value integer)`
          })
        )
        const second = yield* makeClient({ filename, threads: 3 })
        assert.deepStrictEqual(yield* second`select value from reopened`, [])
      })
    ))

  it.effect("maps a configuration conflict opened outside the client to a non-retryable error", () =>
    withTempDir((directory) =>
      Effect.gen(function*() {
        const filename = join(directory, "external.duckdb")
        yield* Effect.scoped(
          Effect.gen(function*() {
            yield* Effect.acquireRelease(
              Effect.promise(() => Duckdb.DuckDBInstance.fromCache(filename, { threads: "1" })),
              (instance) => Effect.sync(() => instance.closeSync())
            )
            const error = yield* makeClient({ filename, threads: 2 }).pipe(Effect.flip)
            assert.strictEqual(error._tag, "SqlError")
            assert.strictEqual(error.reason._tag, "UnknownError")
            assert.isFalse(error.isRetryable)
            assert.include(error.message, filename)
          })
        )
      })
    ))

  it.effect("never shares in-memory databases", () =>
    Effect.gen(function*() {
      const first = yield* makeClient()
      yield* first`create table only_here (value integer)`
      const second = yield* makeClient()
      const error = yield* second`select * from only_here`.pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "SqlSyntaxError")
    }))

  it.effect("reports failures as SqlError", () =>
    Effect.gen(function*() {
      const sql = yield* makeClient()
      const error = yield* sql`select * from missing_table`.pipe(Effect.flip)
      assert.strictEqual(error._tag, "SqlError")
      assert.strictEqual(error.reason._tag, "SqlSyntaxError")
      assert.isFalse(error.isRetryable)
    }))
})
