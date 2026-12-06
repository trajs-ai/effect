/**
 * The public error surface of `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * DuckDB 2.0.1 exposes no structured error fields, so the driver classifies
 * failures by parsing the engine's `<Category> Error:` text. That parsing is
 * tied to one engine version and stays internal: the package publishes
 * `SqlError` / `SqlErrorReason` from `effect/sql/SqlError`, and nothing else.
 * These cases fail if a parser, a classifier or the tagged cause leaks back
 * into the barrel.
 *
 * @since 4.0.0
 */
import * as Duckdb from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"

describe("public error surface", () => {
  it.effect("does not publish the engine text parser", () =>
    Effect.sync(() => {
      for (const name of ["DuckdbError", "parseMessage", "classifyError", "sanitizeSql", "REDACTED_LITERAL"]) {
        assert.notProperty(Duckdb, name, `the package must not export ${name}`)
      }
    }))

  it.effect("keeps the error namespace off the client and connection modules", () =>
    Effect.sync(() => {
      for (const namespace of [Duckdb.DuckdbClient, Duckdb.DuckdbConnection]) {
        for (const name of ["classifyError", "parseMessage", "sanitizeSql", "DuckdbError"]) {
          assert.notProperty(namespace, name, `the module must not export ${name}`)
        }
      }
    }))
})
