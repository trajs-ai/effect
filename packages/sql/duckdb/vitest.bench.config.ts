import { defineConfig } from "vitest/config"

/**
 * Benchmark-only config for `@effect/sql-duckdb`.
 *
 * The root Vitest config excludes `**\/benchmark/**` so benchmarks never join
 * the test gate; this config points Vitest at that directory when a maintainer
 * runs `pnpm bench:duckdb`.
 */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["benchmark/**/*.bench.ts"],
    benchmark: {
      include: ["benchmark/**/*.bench.ts"]
    },
    testTimeout: 120_000,
    hookTimeout: 120_000
  }
})
