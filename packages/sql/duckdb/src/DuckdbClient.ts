/**
 * DuckDB driver for Effect SQL, backed by `@duckdb/node-api`.
 *
 * **Details**
 *
 * This module provides both the DuckDB-specific {@link DuckdbClient} service
 * and the generic {@link Client.SqlClient} service. `make` opens a DuckDB
 * instance through the process-wide instance cache, creates a scoped
 * connection provider, pings the database by default, and closes every
 * connection and the instance when its scope ends.
 *
 * The instance is shared per database path: two layers built for the same file
 * reuse one `DuckDBInstance`, which keeps DuckDB from mounting the same
 * database twice in a process. Connections are acquired from a serialized
 * single connection by default; pass `connectionStrategy` to swap in another
 * policy, such as {@link pooledConnections}.
 *
 * The connection, the pool and the SQL text helpers live in their own modules
 * (`DuckdbConnection`, `DuckdbPool`, `internal/DuckdbSql` and
 * `internal/DuckdbAttach`) and are re-exported here, so this module keeps the
 * public surface it had before the split.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import * as Client from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import * as DuckdbError from "./DuckdbError.ts"
import { insertQuery as compileInsert } from "./DuckdbInsert.ts"
import type { DuckdbInsertOptions } from "./DuckdbInsert.ts"
import {
  type DuckdbConnectionProvider,
  type DuckdbConnectionStrategy,
  type DuckdbConnectionStrategyOptions,
  pooledConnections,
  serializedConnections
} from "./DuckdbPool.ts"
import type { DuckdbResultRepresentation } from "./DuckdbTypeCodec.ts"
import { attachStatement, type DuckdbAttachConfig, type DuckdbAttachType } from "./internal/DuckdbAttach.ts"

export {
  attachStatement,
  type DuckdbAttachConfig,
  type DuckdbAttachType,
  type DuckdbConnectionProvider,
  type DuckdbConnectionStrategy,
  type DuckdbConnectionStrategyOptions,
  pooledConnections,
  serializedConnections
}

const ATTR_DB_SYSTEM_NAME = "db.system.name"
const ATTR_DB_NAMESPACE = "db.namespace"

const DEFAULT_FILENAME = ":memory:"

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
   * tracing and interruption handling. It is closed with the client's scope.
   */
  readonly instance: Duckdb.DuckDBInstance
  /**
   * Compiles and executes one multi-row `INSERT` through this client, returning
   * the `RETURNING` rows (an empty array without a `RETURNING` projection).
   * See `DuckdbInsert.insertQuery` for the accepted options.
   */
  readonly insertQuery: <A extends object = Record<string, unknown>>(
    options: DuckdbInsertOptions
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>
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
 * Configuration for creating a DuckDB client, combining
 * `@duckdb/node-api` instance options with optional Effect-side span
 * attributes and query/result name transforms.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbClientConfig {
  /**
   * Database file path, or `":memory:"` to keep the database in memory
   * (default: `":memory:"`). File paths are opened through the process-wide
   * instance cache, so every client for the same path shares one
   * `DuckDBInstance`; in-memory databases are never shared.
   */
  readonly filename?: string | undefined
  /**
   * Options passed to `DuckDBInstance.fromCache` as-is. Keys and values follow
   * DuckDB's configuration, such as `"threads"` or
   * `"storage_compatibility_version"`.
   */
  readonly options?: Record<string, string> | undefined
  /**
   * Worker threads used by the instance, mapped to the DuckDB `threads`
   * option. Overrides the same key in `options`.
   */
  readonly threads?: number | undefined
  /**
   * Opens the database read-only, mapped to the DuckDB `access_mode` option
   * (`READ_ONLY` or `READ_WRITE`). Overrides the same key in `options`.
   */
  readonly readOnly?: boolean | undefined
  /**
   * Storage format compatibility version, mapped to the DuckDB
   * `storage_compatibility_version` option. Overrides the same key in
   * `options`.
   */
  readonly storageCompatibilityVersion?: string | undefined
  /**
   * Skip the startup ping (default: `false`). Set to `true` to build the
   * client without running a statement and handle connection failures per
   * statement.
   */
  readonly disableInitialPing?: boolean | undefined
  /**
   * Connection policy used by this client. Defaults to
   * {@link serializedConnections}: one connection per client, serialized across
   * statements.
   */
  readonly connectionStrategy?: DuckdbConnectionStrategy | undefined
  /**
   * Databases attached to the instance when the client starts, after the
   * instance opens and before the initial ping. Each entry runs one `ATTACH`
   * statement, so the catalogs are ready for the first user statement and are
   * shared by every connection the strategy leases.
   *
   * A failure to attach fails client construction with the same `SqlError`
   * reason DuckDB reported, under a message naming the alias. `attachStatement`
   * turns one entry into the exact SQL text.
   */
  readonly attach?: ReadonlyArray<DuckdbAttachConfig> | undefined
  /**
   * Row representation for query results (default: `"js"`).
   *
   * **Details**
   *
   * - `"js"`: `getRowObjectsJS`, JavaScript built-ins such as `Date`, `bigint`
   *   and `Uint8Array` (`DECIMAL` is a `number`).
   * - `"json"`: `getRowObjectsJson`, JSON-safe strings for values that have no
   *   lossless JSON form, such as `BIGINT`, `DECIMAL` and timestamps.
   * - `"raw"`: `getRowObjects`, specialized `DuckDB*Value` wrappers.
   *
   * The choice only affects how a result is read; the SQL text, parameter
   * binding and execution path are identical in all three modes.
   */
  readonly resultRepresentation?: DuckdbResultRepresentation | undefined
  readonly spanAttributes?: Record<string, unknown> | undefined
  readonly transformResultNames?: ((str: string) => string) | undefined
  readonly transformQueryNames?: ((str: string) => string) | undefined
}

const instanceOptions = (options: DuckdbClientConfig): Record<string, string> => {
  const merged: Record<string, string> = { ...options.options }
  if (options.threads !== undefined) {
    merged["threads"] = String(options.threads)
  }
  if (options.readOnly !== undefined) {
    merged["access_mode"] = options.readOnly ? "READ_ONLY" : "READ_WRITE"
  }
  if (options.storageCompatibilityVersion !== undefined) {
    merged["storage_compatibility_version"] = options.storageCompatibilityVersion
  }
  return merged
}

/**
 * Creates a `DuckdbClient` that opens the instance through the process-wide
 * instance cache, reuses it across clients for the same path, and closes it
 * when its scope ends. It pings DuckDB by default and maps failures to
 * `SqlError`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const make = (
  options: DuckdbClientConfig
): Effect.Effect<DuckdbClient & Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> =>
  Effect.gen(function*() {
    // Validating the attach configuration is part of construction, so a bad
    // entry fails with a `SqlError` on the effect's error channel instead of
    // becoming a defect inside the layer. `attachStatement` still throws for
    // direct callers.
    const attachments = yield* Effect.forEach(
      options.attach ?? [],
      (config) =>
        Effect.try({
          try: () => ({ alias: config.alias, statement: attachStatement(config) }),
          catch: (cause) =>
            new SqlError({
              reason: new UnknownError({
                message: cause instanceof Error ? cause.message : String(cause),
                operation: "attach",
                cause
              })
            })
        })
    )
    const filename = options.filename ?? DEFAULT_FILENAME
    const compiler = makeCompiler(options.transformQueryNames)
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    const instance = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => Duckdb.DuckDBInstance.fromCache(filename, instanceOptions(options)),
        catch: (cause) =>
          new SqlError({
            reason: DuckdbError.classifyError(
              cause,
              "DuckdbClient: Failed to open the database",
              "connect",
              "connection"
            )
          })
      }),
      (instance) => Effect.sync(() => instance.closeSync())
    )

    const provider = yield* (options.connectionStrategy ?? serializedConnections)(instance, {
      resultRepresentation: options.resultRepresentation
    })

    if (attachments.length > 0 || options.disableInitialPing !== true) {
      yield* Effect.scoped(
        provider.acquirer.pipe(
          Effect.flatMap((connection) =>
            Effect.gen(function*() {
              for (const attachment of attachments) {
                yield* connection.executeUnprepared(attachment.statement, [], undefined).pipe(
                  Effect.mapError((error) => attachFailure(attachment.alias, error))
                )
              }
              if (options.disableInitialPing !== true) {
                yield* connection.executeUnprepared("SELECT 1", [], undefined)
              }
            })
          )
        )
      )
    }

    const client = yield* Client.make({
      driver: "duckdb",
      acquirer: provider.acquirer,
      borrower: provider.borrower,
      ...(provider.transactionAcquirer === undefined ? {} : { transactionAcquirer: provider.transactionAcquirer }),
      onCommitFailure: provider.onCommitFailure,
      compiler,
      isTransaction: provider.isTransaction,
      // DuckDB has no `SAVEPOINT`, so a nested transaction joins the one
      // already open in this fiber instead: the body runs on the same
      // connection, commits nothing on its own, and a failure propagates to the
      // outer level, which rolls the whole transaction back.
      transactionNesting: "join",
      spanAttributes: Object.entries({
        [ATTR_DB_SYSTEM_NAME]: "duckdb",
        [ATTR_DB_NAMESPACE]: filename,
        ...options.spanAttributes
      }),
      transformRows
    })

    return Object.assign(client, {
      [TypeId]: TypeId as TypeId,
      config: options,
      instance,
      insertQuery: <A extends object = Record<string, unknown>>(insertOptions: DuckdbInsertOptions) =>
        Effect.try({
          try: () => compileInsert(insertOptions),
          catch: (cause) =>
            new SqlError({
              reason: new UnknownError({
                message: cause instanceof Error ? cause.message : String(cause),
                operation: "insert",
                cause
              })
            })
        }).pipe(
          Effect.flatMap((query) => client.unsafe<A>(query.sql, query.params))
        )
    })
  })

const attachFailure = (alias: string, error: SqlError): SqlError => {
  const cause = (error.reason as { readonly cause?: unknown }).cause
  return new SqlError({
    reason: DuckdbError.classifyError(
      cause ?? error,
      `DuckdbClient: Failed to attach database "${alias}"`,
      "connect",
      "unknown"
    )
  })
}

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

/**
 * Creates the SQL statement compiler for DuckDB.
 *
 * **Details**
 *
 * The canonical placeholder is `?`, DuckDB's auto-incrementing positional
 * form. Every interpolated value produces exactly one `?` and one entry in the
 * bind array, so placeholders and binds line up one to one by construction.
 * `$1` and `$name` stay available in hand-written SQL, because DuckDB accepts
 * them and the compiler never rewrites literal text; Effect's template API has
 * no way to name a parameter, so `?` is the only form it emits.
 *
 * Identifiers are wrapped in `"`, embedded quotes are doubled, and every dotted
 * segment is quoted separately, so `catalog.schema.table` becomes
 * `"catalog"."schema"."table"` and the case the identifier was defined with is
 * preserved.
 *
 * The compiler borrows the `sqlite` dialect name: DuckDB accepts the same
 * `?` placeholders, `RETURNING` and `ON CONFLICT` shapes, and the shared
 * helpers (`sql.onDialect`, `sql.in`) then choose the branch that matches.
 *
 * The `?` placeholder, identifier escaping and identifier transform come from
 * `Statement.makeCompilerSqlite`; only `updateValues` differs, so this module
 * passes a DuckDB-specific hook instead of keeping a second copy of the shared
 * compiler.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const makeCompiler = (transform?: (_: string) => string): Statement.Compiler =>
  Statement.makeCompilerSqlite(transform, duckdbOnRecordUpdate)

const duckdbOnRecordUpdate: Statement.CompilerOptions["onRecordUpdate"] = (
  placeholders,
  alias,
  columns,
  values,
  returning
) => [
  `(values ${placeholders}) AS ${alias}${columns}${returning ? ` RETURNING ${returning[0]}` : ""}`,
  returning ? values.flat().concat(returning[1]) : values.flat()
]
