/**
 * DuckDB adapter for the shared Effect SQL migration runner.
 *
 * This module re-exports the common `Migrator` loaders and error types and
 * provides `run` and `layer` helpers that apply ordered migrations through the
 * current DuckDB `SqlClient`. `run` returns the applied migration IDs and
 * names, while `layer` runs the migrations during layer construction and
 * provides no services.
 *
 * **Details**
 *
 * DuckDB supports transactional DDL and the SQLite-style migration table, so the
 * shared `Migrator` runs the whole batch in one explicit transaction: a failing
 * migration rolls back every table and every recorded ID from that batch.
 * DuckDB has no `SAVEPOINT`, so a batch is all-or-nothing and a nested
 * transaction cannot be retried on its own.
 *
 * When `schemaDirectory` is set, the dump is rendered from DuckDB's catalog
 * (`duckdb_schemas`, `duckdb_sequences`, `duckdb_tables`, `duckdb_views`,
 * `duckdb_indexes`) plus the rows of the migrations table, and written to
 * `<schemaDirectory>/_schema.sql`. DuckDB stores the DDL of tables, views,
 * indexes and sequences, so replaying the dump recreates the same objects,
 * including nested schemas and identifiers that need quoting. User-defined
 * types and macros are not part of the dump yet; see `MIGRATIONS.md`.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import * as Migrator from "effect/sql/Migrator"
import * as Client from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"

/**
 * @since 4.0.0
 */
export * from "effect/sql/Migrator"
export {
  /**
   * @stability unstable
   * @category loaders
   * @since 4.0.0
   */
  fromFileSystem
} from "effect/sql/MigratorFileSystem"

const quoteIdentifier = (name: string): string => `"${name.replace(/"/g, "\"\"")}"`

const quoteString = (value: string): string => `'${value.replace(/'/g, "''")}'`

const terminated = (statement: string): string => `${statement.trim().replace(/;+$/, "")};`

/**
 * DuckDB stores a sequence's DDL without its schema (`CREATE SEQUENCE counter
 * ...`), so a dump that reused the stored text verbatim would recreate the
 * sequence in `main`. Re-qualify the leading name for non-`main` schemas.
 */
const qualifySequence = (statement: string, schema: string, name: string): string =>
  schema === "main"
    ? statement
    : statement.replace(
      /^(\s*CREATE\s+SEQUENCE\s+)(?:"[^"]*"|[^\s.]+)/i,
      `$1${quoteIdentifier(schema)}.${quoteIdentifier(name)}`
    )

const renderDump = (
  schemas: ReadonlyArray<string>,
  sequences: ReadonlyArray<string>,
  tables: ReadonlyArray<string>,
  views: ReadonlyArray<string>,
  indexes: ReadonlyArray<string>,
  migrations: ReadonlyArray<{ readonly id: number; readonly name: string; readonly createdAt: string | null }>,
  migrationsTable: string
): string => {
  const statements: Array<string> = [
    ...schemas.map((name) => terminated(`CREATE SCHEMA IF NOT EXISTS ${quoteIdentifier(name)}`)),
    ...sequences.map(terminated),
    ...tables.map(terminated),
    ...views.map(terminated),
    ...indexes.map(terminated),
    ...migrations.map((migration) =>
      terminated(
        `INSERT INTO ${
          quoteIdentifier(migrationsTable)
        } ("migration_id", "name", "created_at") VALUES (${migration.id}, ${quoteString(migration.name)}, ${
          migration.createdAt === null ? "NULL" : `TIMESTAMP ${quoteString(migration.createdAt)}`
        })`
      )
    )
  ]
  return statements.join("\n\n") + (statements.length > 0 ? "\n" : "")
}

const dumpSchema = Effect.fnUntraced(
  function*(path: string, migrationsTable: string) {
    const sql = yield* Client.SqlClient
    const fs = yield* FileSystem.FileSystem
    const path_ = yield* Path.Path

    const [schemas, sequences, tables, views, indexes, migrations] = yield* Effect.all([
      sql<{ readonly schema_name: string }>`SELECT schema_name FROM duckdb_schemas()
        WHERE database_name = current_database() AND schema_name <> 'main'
        ORDER BY schema_name`.withoutTransform,
      sql<{ readonly schema_name: string; readonly sequence_name: string; readonly sql: string | null }>`
        SELECT schema_name, sequence_name, sql FROM duckdb_sequences()
        WHERE database_name = current_database() AND NOT temporary AND sql IS NOT NULL
        ORDER BY schema_name, sequence_name`.withoutTransform,
      sql<{ readonly sql: string | null }>`SELECT sql FROM duckdb_tables()
        WHERE database_name = current_database() AND NOT internal AND NOT temporary AND sql IS NOT NULL
        ORDER BY schema_name, table_name`.withoutTransform,
      sql<{ readonly sql: string | null }>`SELECT sql FROM duckdb_views()
        WHERE database_name = current_database() AND NOT internal AND NOT temporary AND sql IS NOT NULL
        ORDER BY schema_name, view_name`.withoutTransform,
      sql<{ readonly sql: string | null }>`SELECT sql FROM duckdb_indexes()
        WHERE database_name = current_database() AND sql IS NOT NULL
        ORDER BY schema_name, index_name`.withoutTransform,
      sql<{ readonly migration_id: number; readonly name: string; readonly created_at: string | null }>`
        SELECT migration_id, name, CAST(created_at AS VARCHAR) AS created_at
        FROM ${sql(migrationsTable)}
        ORDER BY migration_id`.withoutTransform
    ])

    const dump = renderDump(
      schemas.map((row) => row.schema_name),
      sequences.flatMap((row) =>
        row.sql === null ? [] : [qualifySequence(row.sql, row.schema_name, row.sequence_name)]
      ),
      tables.flatMap((row) => row.sql === null ? [] : [row.sql]),
      views.flatMap((row) => row.sql === null ? [] : [row.sql]),
      indexes.flatMap((row) => row.sql === null ? [] : [row.sql]),
      migrations.map((row) => ({ id: row.migration_id, name: row.name, createdAt: row.created_at })),
      migrationsTable
    )

    yield* fs.makeDirectory(path_.dirname(path), { recursive: true })
    yield* fs.writeFileString(path, dump)
  },
  (effect) =>
    Effect.mapError(effect, (error) =>
      new Migrator.MigrationError({
        kind: "Failed",
        message: "Could not dump the DuckDB schema",
        cause: error
      }))
)

/**
 * Runs SQL migrations for DuckDB using the supplied migrator options and
 * returns the applied migration IDs and names.
 *
 * **Details**
 *
 * With `schemaDirectory`, a successful batch also writes the schema to
 * `<schemaDirectory>/_schema.sql`. That dump needs `FileSystem` and `Path` in
 * the environment, matching the other dialects that support schema dumps.
 *
 * @stability unstable
 * @category running
 * @since 4.0.0
 */
export const run: <R2 = never>(
  options: Migrator.MigratorOptions<R2>
) => Effect.Effect<
  ReadonlyArray<readonly [id: number, name: string]>,
  Migrator.MigrationError | SqlError,
  Client.SqlClient | FileSystem.FileSystem | Path.Path | R2
> = Migrator.make({ dumpSchema })

/**
 * Creates a layer that runs the configured DuckDB migrations during layer
 * construction and provides no services.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layer = <R>(
  options: Migrator.MigratorOptions<R>
): Layer.Layer<
  never,
  Migrator.MigrationError | SqlError,
  Client.SqlClient | FileSystem.FileSystem | Path.Path | R
> => Layer.effectDiscard(run(options))
