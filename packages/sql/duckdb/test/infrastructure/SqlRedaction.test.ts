/**
 * TDD demonstration: the red → green pair for `sanitizeSql`.
 *
 * **Details**
 *
 * This file is committed before `sanitizeSql` masks anything, so the suite
 * fails for a behavioral reason (`'secret'` is still present), not because of a
 * missing module or a syntax error. The implementing commit is the minimal
 * change in `test/utils/Sql.ts`. `docs/TESTING.md` records the two command outputs.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { REDACTED_LITERAL, sanitizeSql } from "../utils/Sql.ts"

it.effect("redacts string literals, including doubled quotes", () =>
  Effect.sync(() => {
    assert.strictEqual(
      sanitizeSql("select * from users where name = 'secret' and token = 'a''b'"),
      `select * from users where name = ${REDACTED_LITERAL} and token = ${REDACTED_LITERAL}`
    )
  }))

it.effect("leaves numeric literals and quoted identifiers alone", () =>
  Effect.sync(() => {
    assert.strictEqual(
      sanitizeSql(`select "name" from users where id = 42`),
      `select "name" from users where id = 42`
    )
  }))

it.effect("truncates long statements after redacting", () =>
  Effect.sync(() => {
    const result = sanitizeSql("select 1 from t where " + "x".repeat(50), 20)
    assert.strictEqual(result, "select 1 from t wher...")
    assert.lengthOf(result, 23)
  }))
