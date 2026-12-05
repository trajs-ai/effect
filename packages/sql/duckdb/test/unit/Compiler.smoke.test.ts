/**
 * Smoke test for the unit layer: no database, only the compiler.
 *
 * Replace this file (or add beside it) when TRAJS-5 starts adding compiler
 * behavior; it exists so `test/unit` is a real, collectable layer from day one.
 *
 * @since 4.0.0
 */
import { DuckdbClient } from "@effect/sql-duckdb"
import { it } from "@effect/vitest"
import { Effect } from "effect"
import * as Statement from "effect/sql/Statement"
import { assertCompiled } from "../utils/index.ts"

const sql = Statement.make(Effect.void as never, DuckdbClient.makeCompiler(), [], undefined)

it.effect("compiles identifiers and positional parameters", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`select ${sql("name")} from "users" where id = ${1}`,
      [`select "name" from "users" where id = ?`, [1]]
    )
  }))

it.effect("keeps parameter order for multiple binds", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`select ${1} as first, ${"two"} as second, ${3} as third`,
      ["select ? as first, ? as second, ? as third", [1, "two", 3]]
    )
  }))
