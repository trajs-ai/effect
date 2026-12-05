/**
 * Migration contract for `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * These cases pin the `DuckdbMigrator` behavior the shared `Migrator` builds on
 * top of DuckDB: the SQLite-style migration table, one transaction per batch
 * with a full rollback on failure, idempotent reruns and numeric ordering.
 * `DuckDB` is an embedded single-writer database, so the concurrency case uses
 * two real connections on one file and coordinates them with `Deferred`
 * instead of relying on timeouts.
 *
 * The schema dump is asserted from the generated `_schema.sql` content: DuckDB
 * has no `pg_dump` equivalent, so the dump is rendered from the catalog
 * (`duckdb_tables`, `duckdb_views`, `duckdb_indexes`, `duckdb_sequences`) and
 * the migration rows.
 *
 * @since 4.0.0
 */
import { DuckdbClient, DuckdbMigrator } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, FileSystem, Layer, Path } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import type { MigrationError } from "effect/sql/Migrator"
import * as SqlClient from "effect/sql/SqlClient"
import * as SqlError from "effect/sql/SqlError"
import { memoryClient, withClient, withFileClient } from "../utils/index.ts"

interface DumpFile {
  readonly path: string
  readonly content: string
}

/**
 * A `FileSystem` layer that records `_schema.sql` writes instead of touching
 * the disk, so a dump is asserted as text and the suite never writes into the
 * repository.
 */
const dumpCollector = () => {
  const files: Array<DumpFile> = []
  const layer = FileSystem.layerNoop({
    makeDirectory: () => Effect.void,
    writeFileString: (path, content) =>
      Effect.sync(() => {
        files.push({ path: String(path), content: String(content) })
      })
  })
  return { files, layer }
}

const migration = (body: Effect.Effect<void, unknown, SqlClient.SqlClient>) => body

/**
 * Narrows a `MigrationError | SqlError` from `Effect.flip` without casting
 * through `any`; the assertion names the actual tag when it is not a migration
 * failure.
 */
const migrationError = (error: MigrationError | SqlError.SqlError): MigrationError => {
  if (error._tag !== "MigrationError") {
    throw new Error(`Expected a MigrationError, received ${error._tag}`)
  }
  return error
}

const tableCount = (client: SqlClient.SqlClient, table: string): Effect.Effect<number, SqlError.SqlError> =>
  Effect.map(
    client.unsafe<{ readonly n: number }>(
      `select count(*)::integer as n from duckdb_tables() where table_name = '${table}'`
    ),
    (rows) => rows[0].n
  )

describe("DuckdbMigrator", () => {
  it.effect("applies pending migrations in order and records them", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { files, layer } = dumpCollector()

        const applied = yield* DuckdbMigrator.run({
          loader: DuckdbMigrator.fromRecord({
            "2_seed": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`INSERT INTO items VALUES (1)`
            })),
            "1_items": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`CREATE TABLE items (id INTEGER)`
            }))
          })
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )

        assert.deepStrictEqual(applied, [[1, "items"], [2, "seed"]])
        assert.deepStrictEqual(
          yield* client`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`,
          [{ migration_id: 1, name: "items" }, { migration_id: 2, name: "seed" }]
        )
        assert.deepStrictEqual(yield* client`SELECT id FROM items`, [{ id: 1 }])
        const [record] = yield* client<{ created_at: unknown }>`SELECT created_at FROM effect_sql_migrations`
        assert.isTrue(record.created_at instanceof Date, "created_at is filled in by the column default")
        assert.deepStrictEqual(files, [], "no schemaDirectory means no dump")
      })
    ))

  it.effect("is idempotent: a second run applies nothing and keeps one record per migration", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { layer } = dumpCollector()
        const run = DuckdbMigrator.run({
          loader: DuckdbMigrator.fromRecord({
            "1_items": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`CREATE TABLE items (id INTEGER)`
            }))
          })
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )

        assert.deepStrictEqual(yield* run, [[1, "items"]])
        assert.deepStrictEqual(yield* run, [])
        assert.deepStrictEqual(
          yield* client`SELECT migration_id FROM effect_sql_migrations`,
          [{ migration_id: 1 }]
        )
        assert.deepStrictEqual(yield* client`SELECT id FROM items`, [])
      })
    ))

  it.effect("compares migration ids numerically, not lexically", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { layer } = dumpCollector()
        const loader = DuckdbMigrator.fromRecord({
          "10_ten": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`INSERT INTO order_log VALUES (10)`
          })),
          "2_two": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`INSERT INTO order_log VALUES (2)`
          })),
          "1_one": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`CREATE TABLE order_log (id INTEGER)`
          }))
        })

        const applied = yield* DuckdbMigrator.run({ loader }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )

        assert.deepStrictEqual(applied, [[1, "one"], [2, "two"], [10, "ten"]])
        assert.deepStrictEqual(yield* client`SELECT id FROM order_log`, [{ id: 2 }, { id: 10 }])
      })
    ))

  it.effect("rolls the whole batch back when a migration fails", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { layer } = dumpCollector()

        const error = yield* DuckdbMigrator.run({
          loader: DuckdbMigrator.fromRecord({
            "1_first": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`CREATE TABLE first (id INTEGER)`
              yield* sql`INSERT INTO first VALUES (1)`
            })),
            "2_second": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`CREATE TABLE second (id INTEGER)`
              yield* sql`SELECT * FROM missing_table`
            }))
          })
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer),
          Effect.flip
        )

        const failure = migrationError(error)
        assert.strictEqual(failure.kind, "Failed")
        assert.isTrue(SqlError.isSqlError(failure.cause), "the driver error is kept as the cause")
        assert.strictEqual(yield* tableCount(client, "first"), 0)
        assert.strictEqual(yield* tableCount(client, "second"), 0)
        assert.deepStrictEqual(yield* client`SELECT * FROM effect_sql_migrations`, [])
      })
    ))

  it.effect("rejects duplicate migration ids before touching the database", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { layer } = dumpCollector()
        const body = migration(Effect.void)

        const error = yield* DuckdbMigrator.run({
          loader: DuckdbMigrator.fromRecord({ "1_a": body, "01_b": body })
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer),
          Effect.flip
        )

        assert.strictEqual(migrationError(error).kind, "Duplicates")
        assert.deepStrictEqual(yield* client`SELECT * FROM effect_sql_migrations`, [])
      })
    ))

  it.effect("runs on a file database and a new client sees the applied migrations", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        const { layer } = dumpCollector()
        const loader = DuckdbMigrator.fromRecord({
          "1_items": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`CREATE TABLE items (id INTEGER)`
            yield* sql`INSERT INTO items VALUES (1)`
          }))
        })

        const applied = yield* DuckdbMigrator.run({ loader }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )
        assert.deepStrictEqual(applied, [[1, "items"]])

        const reopened = yield* DuckdbClient.make({ filename: database.filename }).pipe(
          Effect.provide(Reactivity.layer)
        )
        assert.deepStrictEqual(
          yield* DuckdbMigrator.run({ loader }).pipe(
            Effect.provideService(SqlClient.SqlClient, reopened),
            Effect.provide(layer),
            Effect.provide(Path.layer)
          ),
          []
        )
        assert.deepStrictEqual(yield* reopened`SELECT id FROM items`, [{ id: 1 }])
      })
    ))

  it.effect("fails an empty migration set without touching anything", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { files, layer } = dumpCollector()
        const applied = yield* DuckdbMigrator.run({
          loader: DuckdbMigrator.fromRecord({}),
          schemaDirectory: "migrations"
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )

        assert.deepStrictEqual(applied, [])
        assert.deepStrictEqual(files, [], "an empty run does not rewrite the dump")
        assert.deepStrictEqual(yield* client`SELECT * FROM effect_sql_migrations`, [])
      })
    ))

  it.effect("a concurrent run on the same file fails retryably and leaves no partial state", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        const { layer } = dumpCollector()
        const competing = yield* DuckdbClient.make({ filename: database.filename }).pipe(
          Effect.provide(Reactivity.layer)
        )
        // Create the migrations table up front so both runs start from the same catalog.
        yield* DuckdbMigrator.run({ loader: DuckdbMigrator.fromRecord({}) }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )

        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const loader = DuckdbMigrator.fromRecord({
          "1_items": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`CREATE TABLE items (id INTEGER)`
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
          }))
        })

        const winner = yield* DuckdbMigrator.run({ loader }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer),
          Effect.forkChild
        )
        yield* Deferred.await(started)

        const conflict = migrationError(
          yield* DuckdbMigrator.run({ loader }).pipe(
            Effect.provideService(SqlClient.SqlClient, competing),
            Effect.provide(layer),
            Effect.provide(Path.layer),
            Effect.flip
          )
        )
        assert.strictEqual(conflict.kind, "Failed")
        const cause = conflict.cause
        assert.isTrue(SqlError.isSqlError(cause), "the batch failure keeps the driver error as its cause")
        if (!SqlError.isSqlError(cause)) return yield* Effect.die("expected a SqlError cause")
        assert.strictEqual(cause.reason._tag, "SerializationError")
        assert.isTrue(cause.isRetryable)
        assert.strictEqual(yield* tableCount(competing, "items"), 0)

        yield* Deferred.succeed(release, undefined)
        assert.deepStrictEqual(yield* Fiber.join(winner), [[1, "items"]])

        // Retrying the whole run is a no-op because the winner committed it.
        assert.deepStrictEqual(
          yield* DuckdbMigrator.run({ loader }).pipe(
            Effect.provideService(SqlClient.SqlClient, competing),
            Effect.provide(layer),
            Effect.provide(Path.layer)
          ),
          []
        )
        assert.deepStrictEqual(
          yield* client`SELECT migration_id, name FROM effect_sql_migrations`,
          [{ migration_id: 1, name: "items" }]
        )
      })
    ))

  it.effect("dumps schemas, tables, views, indexes, sequences and migration rows", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { files, layer } = dumpCollector()

        yield* DuckdbMigrator.run({
          loader: DuckdbMigrator.fromRecord({
            "1_app": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`CREATE SCHEMA app`
              yield* sql`CREATE SEQUENCE app.counter START 7`
              yield* sql`CREATE TABLE app."Users" ("ID" INTEGER PRIMARY KEY, name VARCHAR NOT NULL)`
              yield* sql`CREATE INDEX users_name ON app."Users" (name)`
              yield* sql`CREATE VIEW app.names AS SELECT name FROM app."Users"`
              yield* sql`INSERT INTO app."Users" ("ID", name) VALUES (1, 'Ada')`
            }))
          }),
          schemaDirectory: "migrations"
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )

        assert.strictEqual(files.length, 1)
        const dump = files[0]
        assert.strictEqual(dump.path, "migrations/_schema.sql")
        const content = dump.content

        assert.isTrue(
          content.includes(`CREATE SCHEMA IF NOT EXISTS "app";`),
          "nested schema is created before its objects"
        )
        assert.isTrue(content.includes("CREATE TABLE app."), "table DDL comes from the catalog")
        assert.isTrue(content.includes("CREATE VIEW app."), "view DDL comes from the catalog")
        assert.isTrue(content.includes("CREATE INDEX users_name ON app."), "index DDL comes from the catalog")
        assert.isTrue(content.includes(`CREATE SEQUENCE "app"."counter"`), "sequence DDL is requalified")
        assert.isTrue(
          content.indexOf(`CREATE SCHEMA IF NOT EXISTS "app";`) < content.indexOf("CREATE TABLE app."),
          "the schema precedes the objects that live in it"
        )
        assert.isTrue(
          content.includes(
            `INSERT INTO "effect_sql_migrations" ("migration_id", "name", "created_at") VALUES (1, 'app', TIMESTAMP '`
          ),
          "the applied migrations are part of the dump"
        )
      })
    ))

  it.effect("schema dump keeps mixed-case identifiers and quotes the migration table", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const { files, layer } = dumpCollector()

        yield* DuckdbMigrator.run({
          loader: DuckdbMigrator.fromRecord({
            "1_types": migration(Effect.gen(function*() {
              const sql = yield* SqlClient.SqlClient
              yield* sql`CREATE TABLE "Order Items" ("Item ID" INTEGER, note VARCHAR)`
            }))
          }),
          table: "Applied Migrations",
          schemaDirectory: "out"
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, client),
          Effect.provide(layer),
          Effect.provide(Path.layer)
        )

        const content = files[0].content
        assert.isTrue(content.includes(`CREATE TABLE "Order Items"`), "mixed-case table keeps its name")
        assert.isTrue(
          content.includes(`INSERT INTO "Applied Migrations"`),
          "the configured migrations table is quoted"
        )
      })
    ))

  it.effect("the generated dump replays into an empty database", () =>
    Effect.gen(function*() {
      const { files, layer } = dumpCollector()
      const source = yield* memoryClient()

      yield* DuckdbMigrator.run({
        loader: DuckdbMigrator.fromRecord({
          "1_app": migration(Effect.gen(function*() {
            const sql = yield* SqlClient.SqlClient
            yield* sql`CREATE SCHEMA app`
            yield* sql`CREATE SEQUENCE app.counter START 7`
            yield* sql`CREATE TABLE app."Users" ("ID" INTEGER PRIMARY KEY, name VARCHAR NOT NULL)`
            yield* sql`CREATE INDEX users_name ON app."Users" (name)`
            yield* sql`CREATE VIEW app.names AS SELECT name FROM app."Users"`
            yield* sql`INSERT INTO app."Users" ("ID", name) VALUES (1, 'Ada')`
          }))
        }),
        schemaDirectory: "migrations"
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, source),
        Effect.provide(layer),
        Effect.provide(Path.layer)
      )

      const replay = yield* memoryClient()
      yield* replay.unsafe(files[0].content).unprepared

      assert.deepStrictEqual(yield* replay`SELECT count(*)::integer AS n FROM app."Users"`, [{ n: 0 }])
      assert.deepStrictEqual(yield* replay`SELECT count(*)::integer AS n FROM app.names`, [{ n: 0 }])
      assert.deepStrictEqual(
        yield* replay<{ readonly value: bigint }>`SELECT nextval('app.counter') AS value`,
        [{ value: 7n }]
      )
      assert.deepStrictEqual(
        yield* replay`SELECT migration_id, name FROM effect_sql_migrations`,
        [{ migration_id: 1, name: "app" }]
      )
      assert.deepStrictEqual(
        yield* replay`SELECT table_name FROM duckdb_tables() WHERE schema_name = 'app' ORDER BY table_name`,
        [{ table_name: "Users" }]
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
              yield* sql`CREATE TABLE items (id INTEGER)`
            }))
          })
        }).pipe(
          Layer.provide(Layer.succeed(SqlClient.SqlClient, client)),
          Layer.provide(fsLayer),
          Layer.provide(Path.layer)
        )

        yield* Effect.provide(Effect.void, migrations)

        assert.deepStrictEqual(yield* client`SELECT id FROM items`, [])
        assert.strictEqual(yield* tableCount(client, "items"), 1)
      })
    ))
})
