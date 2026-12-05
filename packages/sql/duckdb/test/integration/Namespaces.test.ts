/**
 * Integration coverage for nested schemas and dotted identifiers.
 *
 * **Details**
 *
 * DuckDB 2.0 supports schemas nested inside a schema (`finance` containing
 * `reports`), which makes the fully qualified name
 * `catalog.schema.schema.table` — four parts, not three. The compiler quotes
 * every dotted segment, so a template that passes a four-part name must emit
 * four quoted identifiers and the engine must resolve it.
 *
 * The parent schema has to exist first: `CREATE SCHEMA finance.reports` is only
 * a nested-schema statement when `finance` already exists; otherwise DuckDB
 * reads it as `catalog.schema` and rejects an unknown catalog. Both facts are
 * pinned here because the knowledge base currently describes the feature as a
 * plain two-part statement.
 *
 * Maps to the DuckDB 2.0 knowledge base §2.3 and to the measured record §9.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { assertRows, assertSqlError, withClient } from "../utils/index.ts"

it.effect("creates a nested schema, queries it with a four-part name and quotes every segment", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* client`create schema finance`
      yield* client`create schema finance.reports`
      yield* client`create table finance.reports.q1 (amount integer)`
      yield* client`insert into finance.reports.q1 values (${5}), (${7})`

      const qualified = client`select amount from ${client("memory.finance.reports.q1")} order by amount`
      assert.deepStrictEqual(
        qualified.compile(),
        [`select amount from "memory"."finance"."reports"."q1" order by amount`, []],
        "each segment of a four-part name is quoted separately"
      )
      assertRows(yield* qualified, [{ amount: 5 }, { amount: 7 }])

      assertRows(
        yield* client`select schema_name, parent_schema from duckdb_schemas()
          where database_name = 'memory' and schema_name in ('finance', 'reports') order by schema_name`,
        [{ schema_name: "finance", parent_schema: null }, { schema_name: "reports", parent_schema: "finance" }],
        "reports must be recorded as a child of finance"
      )
    })
  ))

it.effect("requires the parent schema before a nested schema can be created", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client.unsafe("create schema finance.reports").pipe(Effect.flip)
      assertSqlError(error, {
        reason: "SqlSyntaxError",
        retryable: false,
        messageIncludes: `"finance" is not a catalog or schema`
      })
    })
  ))

it.effect("addresses the main schema of an in-memory database with three parts", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* client`create table plain (id integer)`
      yield* client`insert into plain values (${1})`
      assertRows(
        yield* client`select id from ${client("memory.main.plain")}`,
        [{ id: 1 }]
      )
    })
  ))
