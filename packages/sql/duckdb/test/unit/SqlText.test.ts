/**
 * Unit coverage for the single SQL text escaping implementation.
 *
 * **Details**
 *
 * The driver embeds caller-supplied identifiers and string literals in SQL it
 * builds itself (the startup `ATTACH`, bulk inserts and the migrator dump), so
 * one escaping bug would spread across several call sites. These cases pin the
 * table of quote/dot/empty-string shapes once, and assert that the public
 * `DuckdbInsert` helpers are the same functions rather than a second copy.
 *
 * @since 4.0.0
 */
import { DuckdbInsert } from "@effect/sql-duckdb"
import { assert, it } from "@effect/vitest"
import { quoteIdentifier, quoteIdentifierSegment, quoteString } from "../../src/internal/DuckdbSql.ts"

const identifierCases: ReadonlyArray<readonly [value: string, expected: string]> = [
  ["name", "\"name\""],
  ["MixedCase", "\"MixedCase\""],
  ["", "\"\""],
  ["weird\"name", "\"weird\"\"name\""],
  ["quote'name", "\"quote'name\""],
  ["schema.table", "\"schema\".\"table\""],
  ["catalog.schema.table", "\"catalog\".\"schema\".\"table\""],
  ["a\"b.c'd", "\"a\"\"b\".\"c'd\""],
  ["trailing.", "\"trailing\".\"\""]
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

it("quotes identifiers per dotted segment and doubles embedded quotes", () => {
  for (const [value, expected] of identifierCases) {
    assert.strictEqual(quoteIdentifier(value), expected)
  }
})

it("quotes a single identifier segment without splitting on dots", () => {
  assert.strictEqual(quoteIdentifierSegment("schema.table"), "\"schema.table\"")
  assert.strictEqual(quoteIdentifierSegment("a\"b"), "\"a\"\"b\"")
})

it("quotes string literals by doubling single quotes", () => {
  for (const [value, expected] of stringCases) {
    assert.strictEqual(quoteString(value), expected)
  }
})

it("keeps the public DuckdbInsert helpers on the shared implementation", () => {
  for (const [value] of identifierCases) {
    assert.strictEqual(DuckdbInsert.escapeIdentifier(value), quoteIdentifier(value))
  }
  for (const [value] of stringCases) {
    assert.strictEqual(DuckdbInsert.escapeString(value), quoteString(value))
  }
})
