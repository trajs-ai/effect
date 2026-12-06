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
 * Connection leasing lives in `DuckdbPool`; this module only wires the driver.
 * The connection adapter, the attach statement builder and the appender
 * wrapper are internal.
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
import { SqlError, UnknownError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import type { DuckdbAppender, DuckdbAppenderError } from "./DuckdbAppender.ts"
import { insertQuery as compileInsert } from "./DuckdbInsert.ts"
import type { DuckdbInsertOptions } from "./DuckdbInsert.ts"
import type { DuckdbConnectionStrategy } from "./DuckdbPool.ts"
import { serializedConnections } from "./DuckdbPool.ts"
import { withClientAppender } from "./internal/appender.ts"
import { attachStatement, type DuckdbAttachConfig } from "./internal/attach.ts"
import { classifyError } from "./internal/classify.ts"
import { attachCompiler, makeCompiler } from "./internal/compiler.ts"
import { compileAndRun } from "./internal/execute.ts"
import { acquire as acquireInstance, instanceOptions } from "./internal/instance.ts"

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
   * instance cache, so clients for the same path share one `DuckDBInstance`
   * while they are open; the cache key includes the instance configuration
   * below, and two open clients that disagree on it fail instead of opening
   * the file twice. In-memory databases are never shared.
   */
  readonly filename?: string | undefined
  /**
   * Raw DuckDB instance configuration. Keys and values follow DuckDB's
   * configuration, such as `"memory_limit"` or `"temp_directory"`.
   *
   * **Details**
   *
   * These options are part of the instance configuration: while one client has
   * a file open, a client for the same file may not pass different values.
   */
  readonly options?: Record<string, string> | undefined
  /**
   * Worker threads used by the instance, mapped to the DuckDB `threads`
   * option. Overrides the same key in `options`.
   *
   * **Details**
   *
   * Part of the instance configuration: two open clients for one file cannot
   * disagree on it.
   */
  readonly threads?: number | undefined
  /**
   * Opens the database read-only, mapped to the DuckDB `access_mode` option
   * (`READ_ONLY` or `READ_WRITE`). Overrides the same key in `options`.
   *
   * **Details**
   *
   * Part of the instance configuration: two open clients for one file cannot
   * disagree on it.
   */
  readonly readOnly?: boolean | undefined
  /**
   * Storage format compatibility version, mapped to the DuckDB
   * `storage_compatibility_version` option. Overrides the same key in
   * `options`.
   *
   * **Details**
   *
   * Part of the instance configuration: two open clients for one file cannot
   * disagree on it.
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
   * **Details**
   *
   * A failure to attach fails client construction with the same `SqlError`
   * reason DuckDB reported, under a message naming the alias.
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
  readonly resultRepresentation?: "js" | "json" | "raw" | undefined
  /**
   * Attributes added to every statement span this client records.
   *
   * **Details**
   *
   * `db.system.name` (`"duckdb"`) and `db.namespace` (the filename) are always
   * set; a key provided here overrides them.
   */
  readonly spanAttributes?: Record<string, unknown> | undefined
  /**
   * Renames result columns after a row has been read.
   *
   * **Details**
   *
   * Applies to every row-returning path: template queries, unprepared
   * statements, streams and the rows `insertQuery` returns for `RETURNING`.
   * It does not apply to `.values` (arrays have no column names) or `.raw`
   * (the driver's native reader).
   */
  readonly transformResultNames?: ((str: string) => string) | undefined
  /**
   * Renames identifiers before they are rendered into SQL.
   *
   * **Details**
   *
   * Applies to template statements (including `sql.insert` and `sql.update`),
   * `client.insertQuery` (table, columns, `ON CONFLICT` targets and
   * `RETURNING`) and the target table of `DuckdbCopy.copyFrom`. It does not
   * rewrite text passed to `sql.unsafe`, which is emitted verbatim, nor calls
   * made directly on `client.instance`.
   */
  readonly transformQueryNames?: ((str: string) => string) | undefined
}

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
    const instanceConfiguration = instanceOptions(options)
    const compiler = makeCompiler(options.transformQueryNames)
    const spanAttributes = {
      [ATTR_DB_SYSTEM_NAME]: "duckdb",
      [ATTR_DB_NAMESPACE]: filename,
      ...options.spanAttributes
    }
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    const instanceLease = yield* Effect.acquireRelease(
      acquireInstance(filename, instanceConfiguration),
      (lease) => Effect.sync(lease.release)
    )
    const instance = instanceLease.instance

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
                yield* connection.executeUnprepared("select 1", [], undefined)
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
      // DuckDB has no `SAVEPOINT`, so a nested transaction joins the one
      // already open in this fiber instead: the body runs on the same
      // connection, commits nothing on its own, and a failure propagates to the
      // outer level, which rolls the whole transaction back.
      transactionNesting: "join",
      spanAttributes: Object.entries(spanAttributes),
      transformRows
    })

    attachCompiler(client, compiler)

    return Object.assign(client, {
      [TypeId]: TypeId as TypeId,
      config: options,
      instance,
      insertQuery: <A extends object = Record<string, unknown>>(insertOptions: DuckdbInsertOptions) =>
        compileAndRun<A>(client, "insert", () => compileInsert(insertOptions, compiler)),
      withAppender: <A, E, R>(
        table: string,
        f: (appender: DuckdbAppender) => Effect.Effect<A, E, R>
      ) =>
        withClientAppender({
          client,
          acquirer: provider.acquirer,
          spanAttributes,
          table,
          f
        })
    })
  })

const attachFailure = (alias: string, error: SqlError): SqlError => {
  const cause = (error.reason as { readonly cause?: unknown }).cause
  return new SqlError({
    reason: classifyError(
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
