/**
 * Configuration for creating a DuckDB client.
 *
 * **Details**
 *
 * This module owns the configuration shape of `DuckdbClient.make` and its
 * layers: the database file, the DuckDB instance options, the Effect-side
 * tracing and naming hooks, and the connection policy. `DuckdbClient`
 * re-exports it, so `DuckdbClient.DuckdbClientConfig` is the same type.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type { DuckdbConnectionStrategy } from "./DuckdbPool.ts"
import type { DuckdbAttachConfig } from "./internal/attach.ts"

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
   * `DuckdbPool.serializedConnections`: one connection per client, serialized
   * across statements.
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
