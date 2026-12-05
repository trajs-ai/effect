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
 * @stability unstable
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import * as Client from "effect/sql/SqlClient"
import type { Acquirer, Borrower, Connection } from "effect/sql/SqlConnection"
import { ConnectionError, SqlError, UnknownError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import * as Stream from "effect/Stream"
import type { DuckdbResultRepresentation } from "./DuckdbTypeCodec.ts"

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
   * Opens the database read-only, mapped to the DuckDB `read_only` option.
   * Overrides the same key in `options`.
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
   * Row representation for query results (default: `"js"`).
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

/**
 * The connection leasing and transaction-state facilities a DuckDB client
 * needs, produced from one `DuckDBInstance`.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbConnectionProvider {
  readonly acquirer: Acquirer
  readonly borrower: Borrower
  readonly isTransaction: (connection: Connection) => boolean
}

/**
 * Creates the connection provider for a client. A strategy owns every
 * connection it opens and must close them when its scope ends.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbConnectionStrategy = (
  instance: Duckdb.DuckDBInstance
) => Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope>

interface DuckdbConnection extends Connection {
  readonly isTransaction: () => boolean
}

/**
 * Connection strategy that opens one connection and serializes every
 * statement, transaction and reserved connection through it.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const serializedConnections: DuckdbConnectionStrategy = (
  instance
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> => makeConnectionPool(instance, 1)

/**
 * Connection strategy that opens `size` connections and leases one per
 * statement; transactions hold a connection for their whole duration. DuckDB
 * allows concurrent readers, but concurrent writers on one file conflict, so
 * a pool is only useful for read-heavy workloads.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const pooledConnections = (size: number): DuckdbConnectionStrategy => {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`DuckdbClient: pool size must be a positive integer, received ${size}`)
  }
  return (instance) => makeConnectionPool(instance, size)
}

const makeConnectionPool = (
  instance: Duckdb.DuckDBInstance,
  size: number
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const connections = yield* Effect.forEach(
      Array.from({ length: size }, (_, index) => index),
      () => makeConnection(instance),
      { concurrency: "unbounded" }
    )
    const queue = yield* Queue.unbounded<DuckdbConnection>()
    yield* Effect.forEach(connections, (connection) => Queue.offer(queue, connection))

    const release = (connection: DuckdbConnection) => Queue.offer(queue, connection)

    return identity<DuckdbConnectionProvider>({
      acquirer: Effect.acquireRelease(Queue.take(queue), release),
      borrower: (f) => Effect.acquireUseRelease(Queue.take(queue), f, release),
      isTransaction: (connection) => (connection as DuckdbConnection).isTransaction()
    })
  })

const makeConnection = (
  instance: Duckdb.DuckDBInstance
): Effect.Effect<DuckdbConnection, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const raw = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => instance.connect(),
        catch: (cause) =>
          new SqlError({
            reason: new ConnectionError({
              message: "DuckdbClient: Failed to open a connection",
              operation: "connect",
              cause
            })
          })
      }),
      (connection) => Effect.sync(() => connection.disconnectSync())
    )
    const state = { inTransaction: false }

    const readRows = (
      reader: Duckdb.DuckDBResultReader,
      transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
    ) => {
      try {
        const rows = reader.getRowObjectsJS()
        return transformRows ? transformRows(rows) : rows
      } finally {
        reader.closeSync()
      }
    }

    const run = (sql: string, params: ReadonlyArray<unknown>) =>
      withInterrupt(
        raw,
        () => raw.runAndReadAll(sql, params as Array<Duckdb.DuckDBValue>),
        "DuckdbClient: Failed to execute statement",
        "execute"
      ).pipe(Effect.tap(() => Effect.sync(() => applyTransactionState(state, sql))))

    return identity<DuckdbConnection>({
      isTransaction: () => state.inTransaction,
      execute(sql, params, transformRows) {
        return Effect.map(run(sql, params), (reader) => readRows(reader, transformRows))
      },
      executeRaw(sql, params) {
        return run(sql, params)
      },
      executeValues(sql, params) {
        return Effect.map(run(sql, params), (reader) => {
          try {
            return reader.getRowsJS()
          } finally {
            reader.closeSync()
          }
        })
      },
      executeValuesUnprepared(sql, params) {
        return Effect.map(run(sql, params), (reader) => {
          try {
            return reader.getRowsJS()
          } finally {
            reader.closeSync()
          }
        })
      },
      executeUnprepared(sql, params, transformRows) {
        return Effect.map(run(sql, params), (reader) => readRows(reader, transformRows))
      },
      executeStream(sql, params, transformRows) {
        return Stream.unwrap(
          Effect.map(run(sql, params), (reader) =>
            Stream.fromIterable(
              readRows(reader, transformRows)
            ))
        )
      }
    })
  })

const withInterrupt = <A>(
  connection: Duckdb.DuckDBConnection,
  run: () => Promise<A>,
  message: string,
  operation: string
): Effect.Effect<A, SqlError> =>
  Effect.callback<A, SqlError>((resume) => {
    let settled = false
    run().then(
      (value) => {
        settled = true
        resume(Effect.succeed(value))
      },
      (cause) => {
        settled = true
        resume(
          Effect.fail(
            new SqlError({
              reason: new UnknownError({ message, operation, cause })
            })
          )
        )
      }
    )
    return Effect.sync(() => {
      // An interrupted statement keeps running on the DuckDB worker threads
      // unless the connection is told to cancel it.
      if (!settled) {
        connection.interrupt()
      }
    })
  })

const transactionCommand = (sql: string): "begin" | "end" | undefined => {
  const normalized = sql.trimStart().toUpperCase()
  if (normalized.startsWith("BEGIN") || normalized.startsWith("START TRANSACTION")) {
    return "begin"
  }
  if (normalized.startsWith("COMMIT") || normalized.startsWith("END")) {
    return "end"
  }
  if (normalized.startsWith("ROLLBACK") && !normalized.startsWith("ROLLBACK TO")) {
    return "end"
  }
  return undefined
}

const applyTransactionState = (state: { inTransaction: boolean }, sql: string) => {
  const command = transactionCommand(sql)
  if (command !== undefined) {
    state.inTransaction = command === "begin"
  }
}

const instanceOptions = (options: DuckdbClientConfig): Record<string, string> => {
  const merged: Record<string, string> = { ...options.options }
  if (options.threads !== undefined) {
    merged["threads"] = String(options.threads)
  }
  if (options.readOnly !== undefined) {
    merged["read_only"] = options.readOnly ? "true" : "false"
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
            reason: new ConnectionError({
              message: "DuckdbClient: Failed to open the database",
              operation: "connect",
              cause
            })
          })
      }),
      (instance) => Effect.sync(() => instance.closeSync())
    )

    const provider = yield* (options.connectionStrategy ?? serializedConnections)(instance)

    if (options.disableInitialPing !== true) {
      yield* Effect.scoped(
        provider.acquirer.pipe(
          Effect.flatMap((connection) => connection.executeUnprepared("SELECT 1", [], undefined))
        )
      )
    }

    return Object.assign(
      yield* Client.make({
        driver: "duckdb",
        acquirer: provider.acquirer,
        borrower: provider.borrower,
        compiler,
        isTransaction: provider.isTransaction,
        spanAttributes: Object.entries({
          [ATTR_DB_SYSTEM_NAME]: "duckdb",
          [ATTR_DB_NAMESPACE]: filename,
          ...options.spanAttributes
        }),
        transformRows
      }),
      {
        [TypeId]: TypeId as TypeId,
        config: options,
        instance
      }
    )
  })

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
 * Creates the SQL statement compiler for DuckDB, using positional `?`
 * placeholders, `"`-escaped identifiers, and an optional query name transform.
 *
 * **Details**
 *
 * DuckDB accepts the SQLite dialect's statement shapes (`RETURNING`,
 * `ON CONFLICT`, `?` parameters), so the shared SQLite compiler is reused.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const makeCompiler = (transform?: (_: string) => string): Statement.Compiler =>
  Statement.makeCompilerSqlite(transform)
