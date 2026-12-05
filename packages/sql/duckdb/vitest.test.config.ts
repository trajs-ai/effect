import * as path from "node:path"
import { defineConfig } from "vitest/config"

/**
 * Package-local Vitest config, so a contributor can run and watch this suite
 * without the repository-wide project matrix:
 *
 * ```sh
 * pnpm --dir packages/sql/duckdb test
 * pnpm --dir packages/sql/duckdb test:watch
 * ```
 *
 * CI still runs the suite through the root config (`--project
 * @effect/sql-duckdb`) so it shares the standard setup.
 */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    setupFiles: [path.join(import.meta.dirname, "../../../vitest.setup.ts")],
    sequence: { concurrent: true },
    // DuckDB work is in-process and fast; a hung query is a bug, not a slow test.
    testTimeout: 15_000,
    hookTimeout: 15_000,
    retry: 0
  }
})
