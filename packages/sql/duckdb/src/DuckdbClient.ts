/**
 * DuckDB driver for Effect SQL, backed by `@duckdb/node-api`.
 *
 * The module exposes the DuckDB-specific {@link DuckdbClient} service and the
 * generic {@link Client.SqlClient} service, like the other SQL drivers. The
 * driver is not implemented yet: every constructor dies.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import type * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import type * as Client from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"

/**
 * Unique runtime identifier used to tag `DuckdbClient` values.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export const TypeId: TypeId = "~@effect/sql-duckdb/DuckdbClient"

/**
 * Type-level literal for the `DuckdbClient` runtime identifier.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export type TypeId = "~@effect/sql-duckdb/DuckdbClient"

/**
 * DuckDB-specific `SqlClient` extension with access to its configuration.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export interface DuckdbClient extends Client.Base {
  readonly [TypeId]: TypeId
  readonly config: DuckdbClientConfig
}

/**
 * Service tag for the active DuckDB SQL client.
 *
 * **When to use**
 *
 * Use to access or provide a DuckDB SQL client through the Effect context.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export const DuckdbClient = Context.Service<DuckdbClient, DuckdbClient & Client.SqlClient>(
  "@effect/sql-duckdb/DuckdbClient"
)

/**
 * Configuration for creating a DuckDB client.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbClientConfig {
  /**
   * Database file path, or `":memory:"` to keep the database in memory.
   */
  readonly filename?: string | undefined
  /**
   * DuckDB configuration options, such as `threads`, passed to the database
   * instance.
   */
  readonly options?: Record<string, string> | undefined
  readonly spanAttributes?: Record<string, unknown> | undefined
  readonly transformResultNames?: ((str: string) => string) | undefined
  readonly transformQueryNames?: ((str: string) => string) | undefined
}

/**
 * Creates a `DuckdbClient` that closes when its scope ends.
 *
 * **Details**
 *
 * Not implemented yet.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const make: (
  options: DuckdbClientConfig
) => Effect.Effect<DuckdbClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> = () =>
  Effect.die("@effect/sql-duckdb: DuckdbClient.make is not implemented")

/**
 * Provides both `DuckdbClient` and generic `SqlClient` services from a
 * `Config`-backed DuckDB client configuration.
 *
 * **Details**
 *
 * Not implemented yet.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layerConfig: (
  config: Config.Wrap<DuckdbClientConfig>
) => Layer.Layer<DuckdbClient | Client.SqlClient, Config.ConfigError | SqlError> = () =>
  Layer.effectContext(Effect.die("@effect/sql-duckdb: DuckdbClient.layerConfig is not implemented"))

/**
 * Provides both `DuckdbClient` and generic `SqlClient` services from a DuckDB
 * client configuration.
 *
 * **Details**
 *
 * Not implemented yet.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layer: (
  config: DuckdbClientConfig
) => Layer.Layer<DuckdbClient | Client.SqlClient, Config.ConfigError | SqlError> = () =>
  Layer.effectContext(Effect.die("@effect/sql-duckdb: DuckdbClient.layer is not implemented"))
