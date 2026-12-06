/**
 * DuckDB support for Effect SQL, backed by `@duckdb/node-api`.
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
 * The runtime type identifier for `DuckdbClient`.
 *
 * @stability unstable
 * @category type IDs
 * @since 4.0.0
 */
export const TypeId: TypeId = "~@effect/sql-duckdb/DuckdbClient"

/**
 * The type-level identifier for `DuckdbClient`.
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
   * the SQL client does not wrap. Requests made directly on it bypass this
   * client's connection strategy, tracing and interruption handling.
   */
  readonly instance: Duckdb.DuckDBInstance
  /**
   * Compiles and executes one multi-row `INSERT` through this client, returning
   * the `RETURNING` rows (an empty array without a `RETURNING` projection).
   *
   * **Details**
   *
   * Identifiers go through this client's compiler, so `transformQueryNames`
   * applies to the table, the columns, the `ON CONFLICT` targets and the
   * `RETURNING` list.
   */
  readonly insertQuery: <A extends object = Record<string, unknown>>(
    options: DuckdbInsertOptions
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>
  /**
   * Runs `f` with a bulk appender on `table`. The appender is closed and the
   * connection released when `f` returns, fails or is interrupted; inside
   * `withTransaction` it uses the transaction's connection, so its rows commit
   * or roll back with that transaction.
   */
  readonly withAppender: <A, E, R>(
    table: string,
    f: (appender: DuckdbAppender) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | DuckdbAppenderError | SqlError, R>
}

/**
 * Service tag for the active DuckDB SQL client.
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
   * Configuration for creating a DuckDB client.
   *
   * @stability unstable
   * @category models
   * @since 4.0.0
   */
  type DuckdbClientConfig
} from "./DuckdbClientConfig.ts"

/**
 * Creates a `DuckdbClient` from a configuration. The instance comes from the
 * process-wide cache: clients for the same file and instance configuration share
 * it, and it closes when the last of them closes; DuckDB is pinged by default,
 * so a failing open surfaces here.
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
