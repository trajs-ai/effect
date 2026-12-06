/**
 * Client construction, configuration and connection-strategy contract.
 */
import { DuckdbClient, DuckdbPool } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Config, Context, Effect, Layer } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import * as Tracer from "effect/Tracer"
import { assertRows, assertSqlError, memoryClient, tempDatabase, withClient } from "./utils.ts"

const databaseNames = (sql: SqlClient.Base) =>
  sql.unsafe<{ readonly database_name: string }>("select database_name from duckdb_databases()").pipe(
    Effect.map((rows) => rows.map((row) => row.database_name))
  )

/** The instance settings a client actually opened with. */
const settings = (
  sql: SqlClient.Base
): Effect.Effect<Record<string, string>, SqlError> =>
  sql.unsafe<{ readonly name: string; readonly value: string }>(
    "select name, value from duckdb_settings() where name in ('threads', 'access_mode', 'storage_compatibility_version')"
  ).pipe(Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.name, row.value]))))

describe("client", () => {
  it.effect("runs a statement and reports a failure as a non-retryable SqlError", () =>
    withClient((client) =>
      Effect.gen(function*() {
        assertRows(yield* client`select 1 as ok`, [{ ok: 1 }])
        const error = yield* client`select * from missing_table`.pipe(Effect.flip)
        assertSqlError(error, { reason: "SqlSyntaxError", retryable: false })
      })
    ))

  it.effect("layer and layerConfig provide both the DuckDB and the generic client", () =>
    Effect.gen(function*() {
      const built = yield* Layer.build(DuckdbClient.layer({ filename: ":memory:" }))
      const duckdb = Context.get(built, DuckdbClient.DuckdbClient)
      const generic = Context.get(built, SqlClient.SqlClient)
      assertRows(yield* duckdb`select 1 as ok`, [{ ok: 1 }])
      assertRows(yield* generic`select 2 as ok`, [{ ok: 2 }])

      const configured = yield* Layer.build(
        DuckdbClient.layerConfig(Config.succeed({ filename: ":memory:", disableInitialPing: true }))
      )
      assertRows(yield* Context.get(configured, DuckdbClient.DuckdbClient)`select 3 as ok`, [{ ok: 3 }])
    }))

  it.effect("opens the instance with the requested thread count", () =>
    Effect.gen(function*() {
      yield* Effect.scoped(Effect.flatMap(
        memoryClient({ threads: 2 }),
        (client) => Effect.map(settings(client), (current) => assert.strictEqual(current["threads"], "2"))
      ))
    }))

  it.effect("opens a file with the requested storage compatibility version", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      yield* Effect.scoped(Effect.flatMap(
        memoryClient({ filename: database.filename, storageCompatibilityVersion: "v1.2.0" }),
        (client) =>
          Effect.map(
            settings(client),
            (current) => assert.strictEqual(current["storage_compatibility_version"], "v1.2.0")
          )
      ))
    }))

  it.effect("lets the typed settings override the raw options and keeps the other options", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      yield* Effect.scoped(Effect.flatMap(
        memoryClient({
          filename: database.filename,
          options: { threads: "8", access_mode: "READ_ONLY", memory_limit: "1GB" },
          threads: 2,
          readOnly: false
        }),
        (client) =>
          Effect.gen(function*() {
            const current = yield* settings(client)
            assert.strictEqual(current["threads"], "2")
            assert.strictEqual(current["access_mode"], "read_write")
            // `access_mode: "READ_ONLY"` in `options` would reject this insert.
            yield* client`create table override_probe (id integer)`
            yield* client`insert into override_probe values (1)`
            assertRows(yield* client`select id from override_probe`, [{ id: 1 }])
          })
      ))
    }))

  it.effect("opens a file read-only and rejects writes with an AuthorizationError", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      yield* Effect.scoped(Effect.flatMap(
        memoryClient({ filename: database.filename }),
        (client) =>
          Effect.gen(function*() {
            yield* client`create table readonly_probe (id integer)`
            yield* client`insert into readonly_probe values (${1})`
          })
      ))

      const readOnly = yield* memoryClient({ filename: database.filename, readOnly: true })
      assert.strictEqual((yield* settings(readOnly))["access_mode"], "read_only")
      assertRows(yield* readOnly`select id from readonly_probe`, [{ id: 1 }])
      const error = yield* readOnly`insert into readonly_probe values (${2})`.pipe(Effect.flip)
      assertSqlError(error, { reason: "AuthorizationError", retryable: false })
    }))

  it.effect("pings at construction unless the initial ping is disabled", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      const missing = `${database.directory}/missing/db.duckdb`
      const error = yield* DuckdbClient.make({ filename: missing }).pipe(
        Effect.provide(Reactivity.layer),
        Effect.flip
      )
      assertSqlError(error, { reason: "ConnectionError", retryable: true })
    }))

  it.effect("leases pooled connections and rejects an invalid pool size", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient({ connectionStrategy: DuckdbPool.pooledConnections(2) })
      const results = yield* Effect.forEach(
        [1, 2, 3, 4],
        (value) => client`select ${value} as value`,
        { concurrency: "unbounded" }
      )
      assert.deepStrictEqual(results.map((rows) => rows[0]), [
        { value: 1 },
        { value: 2 },
        { value: 3 },
        { value: 4 }
      ])

      const error = yield* withClient(
        (pooled) => Effect.asVoid(pooled`select 1`),
        { connectionStrategy: DuckdbPool.pooledConnections(0) }
      ).pipe(Effect.flip)
      assertSqlError(error, {
        reason: "UnknownError",
        retryable: false,
        messageIncludes: "pool size must be a positive integer"
      })
    }))

  it.effect("shares one instance per path and closes it with the last client", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      const side = `${database.directory}/side.duckdb`
      yield* Effect.scoped(
        Effect.gen(function*() {
          const first = Context.get(
            yield* Layer.build(DuckdbClient.layer({ filename: database.filename })),
            DuckdbClient.DuckdbClient
          )
          yield* first.unsafe(`attach '${side}' as side_db`)

          // The second client for the same path shares the instance, so it sees the attached catalog.
          const second = Context.get(
            yield* Layer.build(DuckdbClient.layer({ filename: database.filename })),
            DuckdbClient.DuckdbClient
          )
          assert.isTrue((yield* databaseNames(second)).includes("side_db"))
        })
      )

      const reopened = yield* memoryClient({ filename: database.filename })
      assert.isFalse((yield* databaseNames(reopened)).includes("side_db"))
    }))

  it.effect("rejects a same-path client with a different configuration, never sharing memory", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      yield* Effect.scoped(
        Effect.gen(function*() {
          yield* memoryClient({ filename: database.filename, threads: 2 })
          const error = yield* memoryClient({ filename: database.filename, threads: 3 }).pipe(Effect.flip)
          assertSqlError(error, { reason: "UnknownError", retryable: false, messageIncludes: "threads" })
          assert.include(error.message, `"2"`)
          assert.include(error.message, `"3"`)
        })
      )

      const first = yield* memoryClient()
      yield* first`create table only_here (value integer)`
      const second = yield* memoryClient()
      const error = yield* second`select * from only_here`.pipe(Effect.flip)
      assertSqlError(error, { reason: "SqlSyntaxError", retryable: false })
    }))

  it.effect("applies the query and result name transforms", () =>
    withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client`create table test (first_name text)`
          yield* client`insert into test (first_name) values (${"John"})`
          assertRows(yield* client`select ${client("firstName")} from test`, [{ firstName: "John" }])
        }),
      {
        transformQueryNames: (name) => name === "firstName" ? "first_name" : name,
        transformResultNames: (name) => name === "first_name" ? "firstName" : name
      }
    ))

  it.effect("records the driver identity, namespace, SQL text and method on the query span", () => {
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
        yield* client`select ${1} as value`
        const span = spans.find((candidate) => candidate.attributes.has("db.query.text"))
        assert.ok(span, "expected a span carrying db.query.text")
        assert.strictEqual(span.attributes.get("db.query.text"), "select ? as value")
        assert.strictEqual(span.attributes.get("effect.sql.method"), "execute")
        assert.strictEqual(span.attributes.get("db.system.name"), "duckdb")
        assert.strictEqual(span.attributes.get("db.namespace"), ":memory:")
      })
    ).pipe(Effect.withTracer(tracer))
  })
})
