/**
 * Configuration for creating a DuckDB client.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type { DuckdbConnectionStrategy } from "./DuckdbPool.ts"
import type { DuckdbAttachConfig } from "./internal/attach.ts"

/**
 * Connection and query settings for a DuckDB client.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbClientConfig {
  /**
   * Database file path. Defaults to `":memory:"`, which is never shared; file
   * paths are opened through the process-wide instance cache, so clients for the
   * same path and instance configuration share one instance.
   */
  readonly filename?: string | undefined
  /**
   * Raw DuckDB instance configuration, such as `"memory_limit"` or
   * `"temp_directory"`. While one client has a file open, another client for the
   * same file may not pass different values.
   */
  readonly options?: Record<string, string> | undefined
  /**
   * Worker threads used by the instance, mapped to the DuckDB `threads` option
   * and part of the instance configuration. Overrides the same key in `options`.
   */
  readonly threads?: number | undefined
  /**
   * Opens the database read-only, mapped to the DuckDB `access_mode` option and
   * part of the instance configuration. Overrides the same key in `options`.
   */
  readonly readOnly?: boolean | undefined
  /**
   * Storage format compatibility version, mapped to the DuckDB
   * `storage_compatibility_version` option and part of the instance
   * configuration. Overrides the same key in `options`.
   */
  readonly storageCompatibilityVersion?: string | undefined
  /**
   * Skips the startup ping (default: `false`), so connection failures surface on
   * the first statement instead of at construction.
   */
  readonly disableInitialPing?: boolean | undefined
  /**
   * Connection policy used by this client (default:
   * `DuckdbPool.serializedConnections`).
   */
  readonly connectionStrategy?: DuckdbConnectionStrategy | undefined
  /**
   * Databases attached when the client starts, each through one `ATTACH`
   * statement after the instance opens and before the initial ping.
   */
  readonly attach?: ReadonlyArray<DuckdbAttachConfig> | undefined
  /**
   * Row representation for query results (default: `"js"`): `"js"` for
   * JavaScript built-ins, `"json"` for JSON-safe strings and `"raw"` for the
   * driver's `DuckDB*Value` wrappers.
   */
  readonly resultRepresentation?: "js" | "json" | "raw" | undefined
  /**
   * Attributes added to every statement span. `db.system.name` and
   * `db.namespace` are always set, and a key provided here overrides them.
   */
  readonly spanAttributes?: Record<string, unknown> | undefined
  /**
   * Renames result columns after a row has been read. It applies to
   * row-returning queries and streams, not to `.values` or `.raw`.
   */
  readonly transformResultNames?: ((str: string) => string) | undefined
  /**
   * Renames identifiers before they are rendered into SQL. It applies to
   * template statements, `client.insertQuery` and the target table of
   * `DuckdbCopy.copyFrom`, but not to `sql.unsafe` text or calls made directly
   * on `client.instance`.
   */
  readonly transformQueryNames?: ((str: string) => string) | undefined
}
