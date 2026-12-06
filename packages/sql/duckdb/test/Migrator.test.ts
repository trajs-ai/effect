/**
 * Migration contract: ordered application, batch rollback, schema dump and
 * the layer form.
 */
import { DuckdbMigrator } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import type * as Migrator from "effect/sql/Migrator"
import type { SqlClient as SqlClientService } from "effect/sql/SqlClient"
import * as SqlClient from "effect/sql/SqlClient"
import { assertRows, countRows, memoryClient, withClient } from "./utils.ts"

const dumpCollector = () => {
  const files: Array<{ readonly path: string; readonly content: string }> = []
  const layer = FileSystem.layerNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (path, content) =>
      Effect.sync(() => {
        files.push({ path: String(path), content: String(content) })
      })
  })
  return { files, layer }
}

const migration = (body: Effect.Effect<void, unknown, SqlClientService>) => body

const runMigrations = (
  client: SqlClientService,
  options: Migrator.MigratorOptions<never>,
  layer: Layer.Layer<FileSystem.FileSystem>
) =>
  DuckdbMigrator.run(options).pipe(
    Effect.provideService(SqlClient.SqlClient, client),
    Effect.provide(layer),
    Effect.provide(Path.layer)
  )

describe("DuckdbMigrator", () => {
  it.effect("applies pending migrations in numeric order and is idempotent", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { files, layer } = dumpCollector()
        const loader = DuckdbMigrator.fromRecord({
          "10_ten": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`insert into items values (10)`
          })),
          "2_two": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`insert into items values (2)`
          })),
          "1_items": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`create table items (id integer)`
          }))
        })

        assert.deepStrictEqual(yield* runMigrations(client, { loader }, layer), [
          [1, "items"],
          [2, "two"],
          [10, "ten"]
        ])
        assertRows(yield* client`select id from items order by id`, [{ id: 2 }, { id: 10 }])
        assertRows(
          yield* client`select migration_id, name from effect_sql_migrations order by migration_id`,
          [{ migration_id: 1, name: "items" }, { migration_id: 2, name: "two" }, { migration_id: 10, name: "ten" }]
        )
        assert.deepStrictEqual(yield* runMigrations(client, { loader }, layer), [])
        assert.deepStrictEqual(files, [])
      })
    ))

  it.effect("rolls the whole batch back and rejects duplicate ids before touching the database", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { layer } = dumpCollector()
        const failing = DuckdbMigrator.fromRecord({
          "1_first": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`create table first (id integer)`
            yield* sql`insert into first values (1)`
          })),
          "2_second": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`create table second (id integer)`
            yield* sql`select * from missing_table`
          }))
        })
        const error = yield* runMigrations(client, { loader: failing }, layer).pipe(Effect.flip)
        assert.strictEqual(error._tag, "MigrationError")
        assertRows(
          yield* client`select table_name from duckdb_tables() where table_name in ('first', 'second')`,
          []
        )
        assertRows(yield* client`select * from effect_sql_migrations`, [])

        const body = migration(Effect.void)
        const duplicates = yield* runMigrations(
          client,
          { loader: DuckdbMigrator.fromRecord({ "1_a": body, "01_b": body }) },
          layer
        ).pipe(Effect.flip)
        assert.strictEqual(duplicates._tag === "MigrationError" ? duplicates.kind : undefined, "Duplicates")
      })
    ))

  it.effect("dumps schemas, tables, views, indexes, sequences and migration rows that replay", () =>
    Effect.gen(function*() {
      const { files, layer } = dumpCollector()
      const source = yield* memoryClient()
      yield* runMigrations(source, {
        loader: DuckdbMigrator.fromRecord({
          "1_app": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`create schema app`
            yield* sql`create sequence app.counter start 7`
            yield* sql`create table app."Users" ("ID" integer primary key, name varchar not null)`
            yield* sql`create index users_name on app."Users" (name)`
            yield* sql`create view app.names as select name from app."Users"`
          }))
        }),
        schemaDirectory: "migrations"
      }, layer)

      assert.lengthOf(files, 1)
      assert.strictEqual(files[0].path, "migrations/_schema.sql")
      const content = files[0].content
      assert.include(content, `create schema if not exists "app";`)
      assert.include(content, `CREATE SEQUENCE "app"."counter"`)
      assert.include(content, `CREATE INDEX users_name`)
      assert.include(
        content,
        `insert into "effect_sql_migrations" ("migration_id", "name", "created_at") values (1, 'app'`
      )
      assert.isBelow(content.indexOf(`create schema if not exists "app";`), content.indexOf(`CREATE TABLE app.Users`))

      const replay = yield* memoryClient()
      yield* replay.unsafe(content).unprepared
      assertRows(yield* replay<{ readonly value: bigint }>`select nextval('app.counter') as value`, [{ value: 7n }])
      assertRows(
        yield* replay`select migration_id from effect_sql_migrations`,
        [{ migration_id: 1 }]
      )
    }))

  it.effect("layer runs the migrations during layer construction", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { layer: fsLayer } = dumpCollector()
        const migrations = DuckdbMigrator.layer({
          loader: DuckdbMigrator.fromRecord({
            "1_items": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`create table items (id integer)`
            }))
          })
        }).pipe(
          Layer.provide(Layer.succeed(SqlClient.SqlClient, client)),
          Layer.provide(fsLayer),
          Layer.provide(Path.layer)
        )
        yield* Effect.provide(Effect.void, migrations)
        assert.strictEqual(yield* countRows(client, "items"), 0)
        assertRows(yield* client`select migration_id from effect_sql_migrations`, [{ migration_id: 1 }])
      })
    ))
})
