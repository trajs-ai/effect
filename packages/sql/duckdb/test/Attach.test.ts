/**
 * Integration coverage for attaching other databases to one DuckDB client.
 *
 * **Details**
 *
 * `ATTACH` makes a second DuckDB file or a SQLite file queryable through the
 * same connection, which is what turns one `DuckdbClient` into a multi-database
 * client. The client's `attach` configuration runs every statement once at
 * startup, before the initial ping, on a connection borrowed from the
 * configured strategy, so every leased connection sees the same catalogs.
 *
 * The SQLite case uses Node's built-in `node:sqlite` to create and verify the
 * file, so the test proves interoperability with an independently written
 * database instead of round-tripping through DuckDB's own writer.
 *
 * Maps to the DuckDB 2.0 knowledge base §2.3 and to the measured record §9.
 *
 * @since 4.0.0
 */
import { DuckdbClient, DuckdbPool } from "@effect/sql-duckdb"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { DuckdbAttachConfig, DuckdbAttachType } from "../src/internal/attach.ts"
import { assertRows, assertSqlError, tempDatabase, withClient, withRawFileConnection } from "./utils.ts"

const seedDuckdbFile = (
  filename: string,
  statements: ReadonlyArray<string>
): Effect.Effect<void, SqlError> =>
  Effect.scoped(
    withRawFileConnection(filename, (connection) =>
      Effect.forEach(
        statements,
        (statement) => Effect.promise(() => connection.run(statement)),
        { discard: true }
      ))
  )

const seedSqliteFile = (filename: string, statements: ReadonlyArray<string>): Effect.Effect<void> =>
  Effect.sync(() => {
    const database = new DatabaseSync(filename)
    try {
      for (const statement of statements) {
        database.exec(statement)
      }
    } finally {
      database.close()
    }
  })

const sqliteRows = (filename: string, sql: string): Effect.Effect<ReadonlyArray<Record<string, unknown>>> =>
  Effect.sync(() => {
    const database = new DatabaseSync(filename)
    try {
      return database.prepare(sql).all() as ReadonlyArray<Record<string, unknown>>
    } finally {
      database.close()
    }
  })

it.effect("attaches a second DuckDB file and joins it with the local catalog", () =>
  Effect.gen(function*() {
    const other = yield* tempDatabase()
    yield* seedDuckdbFile(other.filename, [
      "create table events (id integer, label varchar)",
      "insert into events values (1, 'other-a'), (2, 'other-b')"
    ])

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client`create table events (id integer, label varchar)`
          yield* client`insert into events values (${2}, ${"local-b"}), (${3}, ${"local-c"})`

          assertRows(
            yield* client`select l.id, l.label as local_label, o.label as other_label
              from events l join other.main.events o using (id) order by l.id`,
            [{ id: 2, local_label: "local-b", other_label: "other-b" }],
            "the join must resolve both catalogs in one statement"
          )

          yield* client`insert into other.main.events values (${4}, ${"other-d"})`
          assertRows(
            yield* client`select id, label from other.main.events order by id`,
            [
              { id: 1, label: "other-a" },
              { id: 2, label: "other-b" },
              { id: 4, label: "other-d" }
            ],
            "writes must reach the attached file"
          )
        }),
      { attach: [{ alias: "other", url: other.filename, type: "duckdb" }] }
    )
  }))

it.effect("attaches a SQLite file, reads it and writes back to it", () =>
  Effect.gen(function*() {
    const directory = yield* tempDatabase()
    const sqlitePath = join(directory.directory, "external.sqlite")
    yield* seedSqliteFile(sqlitePath, [
      "create table people (id integer primary key, name text)",
      "insert into people values (1, 'Ada'), (2, 'Bob')"
    ])

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          assertRows(
            yield* client`select id, name from lite.main.people order by id`,
            [{ id: 1n, name: "Ada" }, { id: 2n, name: "Bob" }],
            "SQLite rows must be readable through the attached catalog"
          )

          yield* client`insert into lite.main.people values (${3}, ${"Cyd"})`
        }),
      { attach: [{ alias: "lite", url: sqlitePath, type: "sqlite" }] }
    )

    assert.deepStrictEqual(
      yield* sqliteRows(sqlitePath, "select id, name from people order by id"),
      [{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }, { id: 3, name: "Cyd" }],
      "the SQLite file must contain the write made through DuckDB"
    )
  }))

it.effect("makes an attached catalog visible on every pooled connection", () =>
  Effect.gen(function*() {
    const other = yield* tempDatabase()
    yield* seedDuckdbFile(other.filename, [
      "create table counters (id integer)",
      "insert into counters values (1), (2), (3)"
    ])

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          const counts = yield* Effect.all(
            [
              client`select count(*) as count from other.main.counters`,
              client`select count(*) as count from other.main.counters`
            ],
            { concurrency: "unbounded" }
          )
          assert.deepStrictEqual(counts, [[{ count: 3n }], [{ count: 3n }]])
        }),
      {
        connectionStrategy: DuckdbPool.pooledConnections(2),
        attach: [{ alias: "other", url: other.filename, type: "duckdb" }]
      }
    )
  }))

it.effect("reports an attach failure before the client becomes usable", () =>
  Effect.gen(function*() {
    const error = yield* withClient((client) => Effect.asVoid(client`select 1 as value`), {
      attach: [{ alias: "missing", url: "/nonexistent-duckdb-directory/missing.duckdb" }]
    }).pipe(Effect.flip)
    assertSqlError(error, {
      reason: "ConnectionError",
      retryable: true,
      messageIncludes: `Failed to attach database "missing"`
    })
  }))

it.effect("reports an invalid attach configuration on the typed error channel", () =>
  Effect.gen(function*() {
    const invalid: ReadonlyArray<DuckdbAttachConfig> = [
      { alias: "", url: "unused.duckdb" },
      { alias: "db", url: "" },
      { alias: "db", url: "unused.duckdb", type: "unknown" as DuckdbAttachType },
      { alias: "db", url: "unused.duckdb", options: { "not an option": true } },
      { alias: "db", url: "unused.duckdb", options: { key: {} as never } }
    ]

    for (const attach of invalid) {
      const error = yield* withClient(
        (client) => Effect.asVoid(client`select 1 as value`),
        { attach: [attach] }
      ).pipe(Effect.flip)
      assert.strictEqual(error._tag, "SqlError")
      assert.strictEqual(error.reason._tag, "UnknownError")
      assert.match(error.reason.message, /^DuckdbClient: attach/)
    }
  }))

it.effect("reports a duplicate alias instead of silently reusing a catalog", () =>
  Effect.gen(function*() {
    const first = yield* tempDatabase()
    const second = yield* tempDatabase()
    yield* seedDuckdbFile(first.filename, ["create table a (id integer)"])
    yield* seedDuckdbFile(second.filename, ["create table b (id integer)"])

    const error = yield* withClient((client) => Effect.asVoid(client`select 1 as value`), {
      attach: [
        { alias: "same", url: first.filename, type: "duckdb" },
        { alias: "same", url: second.filename, type: "duckdb" }
      ]
    }).pipe(Effect.flip)
    assertSqlError(error, {
      reason: "SqlSyntaxError",
      retryable: false,
      messageIncludes: `Failed to attach database "same"`
    })
  }))
