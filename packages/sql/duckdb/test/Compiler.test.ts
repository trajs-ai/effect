/**
 * Unit coverage for `makeCompiler`.
 *
 * **Details**
 *
 * The compiler is the contract between Effect's tagged templates and DuckDB's
 * SQL dialect, so the tests assert the exact `[sql, params]` pair rather than a
 * free-form snapshot: bind order is part of the contract and a snapshot diff
 * would hide it. The canonical placeholder is `?`; DuckDB also accepts `$1`
 * and `$name`, which the compiler must pass through untouched when they appear
 * in raw SQL.
 *
 * Maps to the DuckDB 2.0 knowledge base: characteristics §3 (Friendly SQL) and
 * §6.1 (prepared statements), and the measured behavior record §2 and §3.
 *
 * @since 4.0.0
 */
import { DuckdbClient } from "@effect/sql-duckdb"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Statement from "effect/sql/Statement"
import { makeCompiler } from "../src/internal/compiler.ts"
import { assertCompiled } from "./utils.ts"

const make = (compiler = makeCompiler()) => Statement.make(Effect.void as never, compiler, [], undefined)

const sql = make()

it.effect("uses ? as the canonical placeholder and keeps binds in template order", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`select ${1} as first, ${"two"} as second, ${true} as third`,
      ["select ? as first, ? as second, ? as third", [1, "two", true]]
    )
  }))

it.effect("does not deduplicate repeated values", () =>
  Effect.sync(() => {
    assertCompiled(sql`select ${1} as a, ${1} as b`, ["select ? as a, ? as b", [1, 1]])
  }))

it.effect("passes $1 and $name placeholders through unchanged", () =>
  Effect.sync(() => {
    const cases: ReadonlyArray<
      readonly [statement: Statement.Statement<unknown>, expected: readonly [string, ReadonlyArray<unknown>]]
    > = [
      [sql.unsafe("select $1 as a, $2 as b", [1, 2]), ["select $1 as a, $2 as b", [1, 2]]],
      [sql.unsafe("select $first as a, $second as b", [1, 2]), ["select $first as a, $second as b", [1, 2]]]
    ]
    for (const [statement, expected] of cases) {
      assertCompiled(statement, expected)
    }
  }))

it.effect("quotes identifiers, preserves case and splits dotted names", () =>
  Effect.sync(() => {
    const cases: ReadonlyArray<readonly [value: string, expected: string]> = [
      ["name", "\"name\""],
      ["MixedCase", "\"MixedCase\""],
      ["schema.table", "\"schema\".\"table\""],
      ["catalog.schema.table", "\"catalog\".\"schema\".\"table\""],
      ["weird\"name", "\"weird\"\"name\""]
    ]
    for (const [value, expected] of cases) {
      assertCompiled(sql`select ${sql(value)}`, [`select ${expected}`, []])
    }
  }))

it.effect("applies and bypasses the identifier transform", () =>
  Effect.sync(() => {
    const transformed = make(makeCompiler((name) => `t_${name}`))
    const statement = transformed`select ${transformed("name")}`
    assert.deepStrictEqual(statement.compile(), ["select \"t_name\"", []])
    assert.deepStrictEqual(statement.compile(true), ["select \"name\"", []])
  }))

it.effect("expands a single row insert", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`insert into ${sql("people")} ${sql.insert({ id: 1, name: "Ada" })}`,
      ["insert into \"people\" (\"id\",\"name\") VALUES (?,?)", [1, "Ada"]]
    )
  }))

it.effect("expands a multi-row insert in row-major bind order", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`insert into ${sql("people")} ${
        sql.insert([
          { id: 1, name: "Ada" },
          { id: 2, name: "Bob" }
        ])
      }`,
      ["insert into \"people\" (\"id\",\"name\") VALUES (?,?),(?,?)", [1, "Ada", 2, "Bob"]]
    )
  }))

it.effect("expands the update helper into column assignments", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`update ${sql("people")} set ${sql.update({ name: "Ada", score: 9.5 })} where id = ${1}`,
      ["update \"people\" set \"name\" = ?, \"score\" = ? where id = ?", ["Ada", 9.5, 1]]
    )
  }))

it.effect("expands updateValues into a VALUES table source", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`update ${sql("people")} set name = changes.name from ${
        sql.updateValues([{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }], "changes")
      } where people.id = changes.id`,
      [
        "update \"people\" set name = changes.name from (values (?,?),(?,?)) AS \"changes\"(\"id\",\"name\") where people.id = changes.id",
        [1, "Ada", 2, "Bob"]
      ]
    )
  }))

it.effect("expands an IN list and an empty list", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`select * from people where id in ${sql.in([1, 2, 3])}`,
      ["select * from people where id in (?,?,?)", [1, 2, 3]]
    )
    assertCompiled(
      sql`select * from people where id in ${sql.in([])}`,
      ["select * from people where id in (SELECT NULL WHERE 1=0)", []]
    )
  }))

it.effect("keeps Friendly SQL byte-for-byte", () =>
  Effect.sync(() => {
    const cases: ReadonlyArray<string> = [
      "FROM people SELECT name, score",
      "SELECT category, sum(score) FROM sales GROUP BY ALL",
      "SELECT COLUMNS('^sales_') FROM monthly",
      "SELECT name, score, FROM people",
      "SELECT * EXCLUDE (secret) FROM people",
      "SELECT * FROM people ORDER BY ALL"
    ]
    for (const query of cases) {
      assertCompiled(sql.unsafe(query), [query, []])
    }
  }))

it.effect("leaves semicolons inside literals and comments to the executor", () =>
  Effect.sync(() => {
    const cases: ReadonlyArray<string> = [
      "select ';' as value",
      "select 'a'';b' as value",
      "select 1 -- ; not a separator",
      "select 1 /* ; not a separator */"
    ]
    for (const query of cases) {
      assertCompiled(sql.unsafe(query), [query, []])
    }
  }))

it.effect("selects the sqlite dialect branch for shared helpers", () =>
  Effect.sync(() => {
    assert.strictEqual(
      sql.onDialect({
        sqlite: () => "sqlite",
        pg: () => "pg",
        mysql: () => "mysql",
        mssql: () => "mssql",
        clickhouse: () => "clickhouse"
      }),
      "sqlite"
    )
  }))

it.effect("selects sqlite through onDialectOrElse as well", () =>
  Effect.sync(() => {
    assert.strictEqual(
      sql.onDialectOrElse({
        sqlite: () => "sqlite",
        orElse: () => "other"
      }),
      "sqlite"
    )
  }))

it.effect("keeps the updateValues text when the compiler is built from makeCompilerSqlite", () =>
  Effect.sync(() => {
    assertCompiled(
      sql`update ${sql("people")} set name = changes.name from ${
        sql.updateValues([{ id: 1, name: "Ada" }], "changes")
      } where people.id = changes.id`,
      [
        "update \"people\" set name = changes.name from (values (?,?)) AS \"changes\"(\"id\",\"name\") where people.id = changes.id",
        [1, "Ada"]
      ]
    )
  }))
