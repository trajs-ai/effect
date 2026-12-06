/**
 * Unit coverage for the single SQL text escaping implementation.
 *
 * **Details**
 *
 * The driver embeds caller-supplied identifiers and string literals in SQL it
 * builds itself (the startup `ATTACH`, bulk inserts and the migrator dump), so
 * one escaping bug would spread across several call sites. These cases pin the
 * table of quote and empty-string shapes once through the one internal
 * implementation in `internal/sql.ts`, which every SQL-building call site
 * shares, rather than keeping a second copy. A dotted table reference is
 * rendered by the statement compiler, not by these helpers.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { quoteIdentifierSegment, quoteString } from "../src/internal/sql.ts"

const escapeIdentifier = quoteIdentifierSegment
const escapeString = quoteString

const identifierCases: ReadonlyArray<readonly [value: string, expected: string]> = [
  ["name", "\"name\""],
  ["MixedCase", "\"MixedCase\""],
  ["", "\"\""],
  ["weird\"name", "\"weird\"\"name\""],
  ["quote'name", "\"quote'name\""],
  ["schema.table", "\"schema.table\""],
  ["a\"b.c'd", "\"a\"\"b.c'd\""],
  ["trailing.", "\"trailing.\""]
]

const stringCases: ReadonlyArray<readonly [value: string, expected: string]> = [
  ["", "''"],
  ["Ada", "'Ada'"],
  ["it's", "'it''s'"],
  ["'quoted'", "'''quoted'''"],
  ["a\"b'c", "'a\"b''c'"],
  ["'; drop table people; --", "'''; drop table people; --'"],
  ["both ' and \"", "'both '' and \"'"]
]

it("quotes a single identifier name and doubles embedded quotes", () => {
  for (const [value, expected] of identifierCases) {
    assert.strictEqual(escapeIdentifier(value), expected)
  }
})

it("quotes string literals by doubling single quotes", () => {
  for (const [value, expected] of stringCases) {
    assert.strictEqual(escapeString(value), expected)
  }
})
