/**
 * Unit coverage for the `INSERT` helpers: SQL text, column order, conflicts
 * and the errors raised before a statement ever reaches DuckDB.
 *
 * @since 4.0.0
 */
import { DuckdbInsert } from "@effect/sql-duckdb"
import { DuckdbInsertError } from "@effect/sql-duckdb/DuckdbInsert"
import { assert, describe, it } from "@effect/vitest"

const captureInsertError = (f: () => unknown): DuckdbInsertError => {
  try {
    f()
  } catch (cause) {
    if (cause instanceof DuckdbInsertError) return cause
    throw cause
  }
  throw new Error("expected DuckdbInsertError")
}

describe("DuckdbInsert.insertQuery", () => {
  it("compiles a positional multi-row insert", () => {
    assert.deepStrictEqual(
      DuckdbInsert.insertQuery({
        table: "people",
        values: [{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }]
      }),
      {
        sql: `insert into "people" ("id", "name") values (?, ?), (?, ?)`,
        params: [1, "Ada", 2, "Bob"]
      }
    )
  })

  it("quotes dotted table names per segment and doubles embedded quotes", () => {
    assert.strictEqual(
      DuckdbInsert.insertQuery({ table: `main.pe"ople`, values: [{ id: 1 }] }).sql,
      `insert into "main"."pe""ople" ("id") values (?)`
    )
  })

  it("supports INSERT OR IGNORE and INSERT OR REPLACE", () => {
    assert.strictEqual(
      DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1 }], or: "ignore" }).sql,
      `insert or ignore into "t" ("id") values (?)`
    )
    assert.strictEqual(
      DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1 }], or: "replace" }).sql,
      `insert or replace into "t" ("id") values (?)`
    )
  })

  it("supports ON CONFLICT DO NOTHING with and without a target", () => {
    assert.strictEqual(
      DuckdbInsert.insertQuery({
        table: "t",
        values: [{ id: 1 }],
        onConflict: { action: "nothing", columns: ["id"] }
      }).sql,
      `insert into "t" ("id") values (?) on conflict ("id") do nothing`
    )
    assert.strictEqual(
      DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1 }], onConflict: { action: "nothing" } }).sql,
      `insert into "t" ("id") values (?) on conflict do nothing`
    )
  })

  it("binds ON CONFLICT DO UPDATE assignments after the values", () => {
    assert.deepStrictEqual(
      DuckdbInsert.insertQuery({
        table: "people",
        values: [{ id: 1, name: "Ada" }],
        onConflict: { action: "update", columns: ["id"], set: { name: "Grace" } }
      }),
      {
        sql: `insert into "people" ("id", "name") values (?, ?) on conflict ("id") do update set "name" = ?`,
        params: [1, "Ada", "Grace"]
      }
    )
  })

  it("compiles INSERT ... BY NAME with a named VALUES alias", () => {
    assert.deepStrictEqual(
      DuckdbInsert.insertQuery({
        table: "people",
        byName: true,
        values: [{ name: "Ada", id: 1 }, { id: 2, name: "Bob" }]
      }),
      {
        sql: `insert into "people" by name select * from (values (?, ?), (?, ?)) as "values" ("name", "id")`,
        params: ["Ada", 1, "Bob", 2]
      }
    )
  })

  it("fills NULL for a column a BY NAME row omits", () => {
    assert.deepStrictEqual(
      DuckdbInsert.insertQuery({
        table: "people",
        byName: true,
        values: [{ id: 1, name: "Ada" }, { id: 2, score: 3.5 }]
      }),
      {
        sql:
          `insert into "people" by name select * from (values (?, ?, ?), (?, ?, ?)) as "values" ("id", "name", "score")`,
        params: [1, "Ada", null, 2, null, 3.5]
      }
    )
  })

  it("quotes every RETURNING column as an identifier", () => {
    assert.strictEqual(
      DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1 }], returning: ["id"] }).sql,
      `insert into "t" ("id") values (?) returning "id"`
    )
    assert.strictEqual(
      DuckdbInsert.insertQuery({
        table: "t",
        values: [{ id: 1 }],
        returning: ["id", `we"ird`, `a.b`]
      }).sql,
      `insert into "t" ("id") values (?) returning "id", "we""ird", "a"."b"`
    )
  })

  it("rejects an empty RETURNING list", () => {
    assert.strictEqual(
      captureInsertError(() => DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1 }], returning: [] })).reason,
      "InvalidOption"
    )
  })

  it("rejects an empty values array", () => {
    assert.strictEqual(
      captureInsertError(
        () => DuckdbInsert.insertQuery({ table: "t", values: [] })
      ).reason,
      "EmptyValues"
    )
  })

  it("rejects combining OR handling with ON CONFLICT", () => {
    assert.strictEqual(
      captureInsertError(
        () =>
          DuckdbInsert.insertQuery({
            table: "t",
            values: [{ id: 1 }],
            or: "ignore",
            onConflict: { action: "nothing" }
          })
      ).reason,
      "ConflictingOptions"
    )
  })

  it("rejects a row with an extra key in the positional form", () => {
    assert.strictEqual(
      captureInsertError(
        () => DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1 }, { id: 2, name: "Bob" }] })
      ).reason,
      "UnknownColumn"
    )
  })

  it("rejects a row with a missing key in the positional form", () => {
    assert.strictEqual(
      captureInsertError(
        () => DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1, name: "Ada" }, { id: 2 }] })
      ).reason,
      "MissingColumn"
    )
  })

  it("rejects a BY NAME row with a column outside an explicit column list", () => {
    assert.strictEqual(
      captureInsertError(
        () =>
          DuckdbInsert.insertQuery({
            table: "t",
            byName: true,
            columns: ["id"],
            values: [{ id: 1, name: "Ada" }]
          })
      ).reason,
      "UnknownColumn"
    )
  })
})
