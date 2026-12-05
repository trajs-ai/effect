/**
 * DuckDB versions the test suite is pinned to.
 *
 * **Details**
 *
 * `package.json` pins `@duckdb/node-api` to the exact version below, and
 * `Versions.test.ts` asserts that the native library reports the same DuckDB
 * engine version at runtime. Update the pins together with the lockfile; a
 * version drift is a deliberate decision, not an incidental update.
 *
 * `2.0.1-r.1` is the Node.js Neo client revision that bundles DuckDB `2.0.1`.
 *
 * @since 4.0.0
 */
export const DUCKDB_VERSION = "2.0.1" as const

/**
 * Exact `@duckdb/node-api` version pinned in `package.json`.
 *
 * @since 4.0.0
 */
export const NODE_API_VERSION = "2.0.1-r.1" as const

/**
 * The engine version as reported by `@duckdb/node-api`'s `version()` helper,
 * including its `v` prefix.
 *
 * @since 4.0.0
 */
export const DUCKDB_VERSION_STRING = `v${DUCKDB_VERSION}` as const
