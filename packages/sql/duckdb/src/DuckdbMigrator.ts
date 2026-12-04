/**
 * DuckDB adapter for the shared Effect SQL migration runner.
 *
 * The module re-exports the common `Migrator` loaders and error types, and
 * exposes `run` and `layer` helpers that apply ordered migrations through the
 * current DuckDB `SqlClient`. The driver is not implemented yet: both helpers
 * die.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Migrator from "effect/sql/Migrator"
import type * as Client from "effect/sql/SqlClient"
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

/**
 * Runs SQL migrations for DuckDB using the supplied migrator options and
 * returns the applied migration IDs and names.
 *
 * **Details**
 *
 * Not implemented yet.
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
  Client.SqlClient | R2
> = () => Effect.die("@effect/sql-duckdb: DuckdbMigrator.run is not implemented")

/**
 * Creates a layer that runs the configured DuckDB migrations during layer
 * construction and provides no services.
 *
 * **Details**
 *
 * Not implemented yet.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layer: <R>(
  options: Migrator.MigratorOptions<R>
) => Layer.Layer<
  never,
  Migrator.MigrationError | SqlError,
  Client.SqlClient | R
> = () => Layer.effectDiscard(Effect.die("@effect/sql-duckdb: DuckdbMigrator.layer is not implemented"))
