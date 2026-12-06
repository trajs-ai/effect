/**
 * DuckDB driver for Effect SQL, backed by `@duckdb/node-api`.
 *
 * **Details**
 *
 * This module provides both the DuckDB-specific {@link DuckdbClient} service
 * and the generic {@link Client.SqlClient} service. `make` opens a DuckDB
 * instance through the process-wide instance cache, creates a scoped
 * connection provider, pings the database by default, and closes every
 * connection when its scope ends.
 *
 * The instance is shared per database file and instance configuration: clients
 * built for the same file with the same options reuse one `DuckDBInstance`, and
 * it closes when the last of them closes. DuckDB itself allows only one
 * configuration per file in a process, so a client that asks for different
 * options while the file is open fails with a non-retryable `SqlError` that
 * names the conflicting options; {@link DuckdbClientConfig.options} and the
 * typed shortcuts document which values form that configuration. In-memory
 * databases are never shared.
 *
 * Connections are acquired from a serialized single connection by default;
 * pass `connectionStrategy` to swap in another policy, such as
 * `pooledConnections`.
 *
 * Connection leasing lives in `DuckdbPool`; construction lives in
 * `internal/make.ts`. The connection adapter, the attach statement builder and
 * the appender wrapper are internal.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import * as Client from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import type { DuckdbAppender, DuckdbAppenderError } from "./DuckdbAppender.ts"
import type { DuckdbClientConfig } from "./DuckdbClientConfig.ts"
import type { DuckdbInsertOptions } from "./DuckdbInsert.ts"
import { makeClient } from "./internal/make.ts"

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
 * DuckDB-specific `SqlClient` extension with access to its configuration and
 * the underlying `DuckDBInstance`.
 *
 * @stability unstable
 * @category services
 * @since 4.0.0
 */
export interface DuckdbClient extends Client.Base {
  readonly [TypeId]: TypeId
  readonly config: DuckdbClientConfig
  /**
   * The `@duckdb/node-api` instance behind this client, for driver features
   * the SQL client does not wrap, such as appenders or custom functions.
   * Requests made directly on it bypass this client's connection strategy,
   * tracing and interruption handling. It is closed when the last client that
   * shares it closes.
   */
  readonly instance: Duckdb.DuckDBInstance
  /**
   * Compiles and executes one multi-row `INSERT` through this client, returning
   * the `RETURNING` rows (an empty array without a `RETURNING` projection).
   * See `DuckdbInsert.insertQuery` for the accepted options.
   *
   * **Details**
   *
   * Identifiers are compiled with this client's compiler, so
   * `transformQueryNames` applies to the table, the columns, the `ON CONFLICT`
   * targets and the `RETURNING` list, exactly as it does for a template
   * statement.
   */
  readonly insertQuery: <A extends object = Record<string, unknown>>(
    options: DuckdbInsertOptions
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>
  /**
   * Runs `f` with a bulk appender on `table`.
   *
   * **Details**
   *
   * The client leases one connection from its `connectionStrategy` and closes
   * the appender when `f` returns, fails or is interrupted. Inside
   * `client.withTransaction` the appender uses the transaction's connection, so
   * rows it appends are committed or rolled back with that transaction. Every
   * call records a `duckdb.appender` span naming the target table.
   *
   * This is the only supported way to bulk-write rows: it participates in the
   * client's transactions, spans and connection strategy.
   */
  readonly withAppender: <A, E, R>(
    table: string,
    f: (appender: DuckdbAppender) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | DuckdbAppenderError | SqlError, R>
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

export {
  /**
   * Configuration for creating a DuckDB client, combining
   * `@duckdb/node-api` instance options with optional Effect-side span
   * attributes and query/result name transforms.
   *
   * **Details**
   *
   * Each field documents whether it is part of the instance configuration (the
   * cache key that DuckDB allows only one value of per file) or an Effect-side
   * option. See `DuckdbClientConfig` for the full per-field description.
   *
   * @stability unstable
   * @category models
   * @since 4.0.0
   */
  type DuckdbClientConfig
} from "./DuckdbClientConfig.ts"

/**
 * Creates a `DuckdbClient` from a configuration.
 *
 * **Details**
 *
 * The instance is taken from the process-wide cache: clients for the same file
 * and the same instance configuration share it, and it closes when the last of
 * them closes. A client that asks for a different configuration while the file
 * is open fails with a non-retryable `SqlError` naming the conflicting options.
 * DuckDB is pinged by default so a failing open surfaces at construction.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const make = (
  options: DuckdbClientConfig
): Effect.Effect<DuckdbClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> =>
  Effect.map(
    makeClient(options),
    (client) => Object.assign(client, { [TypeId]: TypeId }) as DuckdbClient & Client.SqlClient
  )

/**
 * Provides both `DuckdbClient` and generic `SqlClient` services from a
 * `Config`-backed DuckDB client configuration.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layerConfig: (
  config: Config.Wrap<DuckdbClientConfig>
) => Layer.Layer<DuckdbClient | Client.SqlClient, Config.ConfigError | SqlError> = (
  config: Config.Wrap<DuckdbClientConfig>
): Layer.Layer<DuckdbClient | Client.SqlClient, Config.ConfigError | SqlError> =>
  Layer.effectContext(
    Config.unwrap(config).pipe(
      Effect.flatMap(make),
      Effect.map((client) =>
        Context.make(DuckdbClient, client).pipe(
          Context.add(Client.SqlClient, client)
        )
      )
    )
  ).pipe(Layer.provide(Reactivity.layer))

/**
 * Provides both `DuckdbClient` and generic `SqlClient` services from a DuckDB
 * client configuration.
 *
 * @stability unstable
 * @category layers
 * @since 4.0.0
 */
export const layer = (
  config: DuckdbClientConfig
): Layer.Layer<DuckdbClient | Client.SqlClient, SqlError> =>
  Layer.effectContext(
    Effect.map(make(config), (client) =>
      Context.make(DuckdbClient, client).pipe(
        Context.add(Client.SqlClient, client)
      ))
  ).pipe(Layer.provide(Reactivity.layer))
