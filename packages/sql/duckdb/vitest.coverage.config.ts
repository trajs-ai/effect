import * as path from "node:path"
import { defineConfig } from "vitest/config"

/**
 * Coverage run for `@effect/sql-duckdb` alone.
 *
 * ```sh
 * pnpm --dir packages/sql/duckdb coverage
 * ```
 *
 * The threshold is intentionally about the source that exists today, not a
 * target for future business code: it fails when a change *reduces* coverage
 * below what the suite already guarantees. `src/index.ts` is a generated
 * barrel of re-exports and has no executable statements worth counting.
 */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["test/**/*.test.ts"],
    setupFiles: [path.join(import.meta.dirname, "../../../vitest.setup.ts")],
    sequence: { concurrent: true },
    testTimeout: 15_000,
    hookTimeout: 15_000,
    coverage: {
      enabled: true,
      provider: "v8",
      reporter: ["text", "html", "json-summary"],
      reportsDirectory: path.join(import.meta.dirname, "coverage"),
      include: ["src/**/*.ts"],
      exclude: ["src/index.ts", "src/**/*.d.ts"],
      thresholds: {
        lines: 80,
        functions: 75,
        branches: 75,
        statements: 80
      }
    }
  }
})
