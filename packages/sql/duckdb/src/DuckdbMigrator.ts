/**
 * DuckDB adapter for the shared Effect SQL migration runner.
 *
 * A batch runs in one explicit transaction, so a failing migration rolls back
 * every table and recorded ID from that batch; DuckDB has no `SAVEPOINT`. With
 * `schemaDirectory`, the schema is also dumped to `<schemaDirectory>/_schema.sql`.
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
import { quoteIdentifierSegment, quoteString } from "./internal/sql.ts"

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
      `$1${quoteIdentifierSegment(schema)}.${quoteIdentifierSegment(name)}`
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
    ...schemas.map((name) => terminated(`create schema if not exists ${quoteIdentifierSegment(name)}`)),
    ...sequences.map(terminated),
    ...tables.map(terminated),
    ...views.map(terminated),
    ...indexes.map(terminated),
    ...migrations.map((migration) =>
      terminated(
        `insert into ${
          quoteIdentifierSegment(migrationsTable)
        } ("migration_id", "name", "created_at") values (${migration.id}, ${quoteString(migration.name)}, ${
          migration.createdAt === null ? "null" : `timestamp ${quoteString(migration.createdAt)}`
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
      sql<{ readonly schema_name: string }>`select schema_name from duckdb_schemas()
        where database_name = current_database() and schema_name <> 'main'
        order by schema_name`.withoutTransform,
      sql<{ readonly schema_name: string; readonly sequence_name: string; readonly sql: string | null }>`
        select schema_name, sequence_name, sql from duckdb_sequences()
        where database_name = current_database() and not temporary and sql is not null
        order by schema_name, sequence_name`.withoutTransform,
      sql<{ readonly sql: string | null }>`select sql from duckdb_tables()
        where database_name = current_database() and not internal and not temporary and sql is not null
        order by schema_name, table_name`.withoutTransform,
      sql<{ readonly sql: string | null }>`select sql from duckdb_views()
        where database_name = current_database() and not internal and not temporary and sql is not null
        order by schema_name, view_name`.withoutTransform,
      sql<{ readonly sql: string | null }>`select sql from duckdb_indexes()
        where database_name = current_database() and sql is not null
        order by schema_name, index_name`.withoutTransform,
      sql<{ readonly migration_id: number; readonly name: string; readonly created_at: string | null }>`
        select migration_id, name, cast(created_at as varchar) as created_at
        from ${sql(migrationsTable)}
        order by migration_id`.withoutTransform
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
