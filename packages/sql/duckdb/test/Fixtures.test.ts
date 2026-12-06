/**
 * Self-tests for the fixtures and assertions in `test/utils.ts`.
 *
 * **Details**
 *
 * Test infrastructure is code too: a broken fixture produces green tests that
 * prove nothing. These cases pin the behavior the rest of the suite relies on —
 * scope-managed cleanup, type assertions, compiling, fault injection and error
 * assertions — so a regression in the helpers fails here first.
 *
 * @since 4.0.0
 */
import { DuckdbClient } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Statement from "effect/sql/Statement"
import { stat } from "node:fs/promises"
import { makeCompiler } from "../src/internal/compiler.ts"
import {
  assertColumnTypes,
  assertCompiled,
  assertRowKeys,
  assertRows,
  assertSqlError,
  captureFault,
  faults,
  fileClient,
  jsTypeOf,
  memoryClient,
  rawConnection,
  sqlErrorCauseMessage,
  withFileClient,
  withRawConnection
} from "./utils.ts"

const exists = (path: string): Effect.Effect<boolean> => Effect.promise(() => stat(path).then(() => true, () => false))

// The compiler-only statement constructor lets a unit test compile SQL without
// opening a database.
const compiler = makeCompiler()
const sql = Statement.make(Effect.void as never, compiler, [], undefined)

describe("fixtures", () => {
  it.effect("memoryClient runs against an isolated in-memory database", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient()
      const rows = yield* client`select 1 as ok`
      assertRows(rows, [{ ok: 1 }])
    }))

  it.effect("fileClient creates its database file and removes the directory with the scope", () =>
    Effect.gen(function*() {
      let directory = ""
      const state = yield* Effect.scoped(
        Effect.gen(function*() {
          const { client, database } = yield* fileClient()
          directory = database.directory
          const rows = yield* client`select 42 as answer`
          return {
            fileExisted: yield* exists(database.filename),
            rows
          }
        })
      )

      // Nested `Effect.scoped` is the one place this suite closes a scope by
      // hand: the test has to observe state *after* the fixture's finalizer.
      assert.isTrue(state.fileExisted, "the database file should exist while the scope is open")
      assertRows(state.rows, [{ answer: 42 }])
      assert.isFalse(yield* exists(directory), "the temporary directory should be removed")
    }))

  it.effect("rawConnection exposes driver features such as appenders", () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        yield* Effect.promise(() => connection.run("create table append_target (id integer, name varchar)"))
        const appender = yield* Effect.promise(() => connection.createAppender("append_target"))
        appender.appendInteger(1)
        appender.appendVarchar("duck")
        appender.endRow()
        appender.closeSync()

        const reader = yield* Effect.promise(() => connection.runAndReadAll("select id, name from append_target"))
        try {
          assertRows(reader.getRowObjectsJS(), [{ id: 1, name: "duck" }])
        } finally {
          reader.closeSync()
        }
      })
    ))
})

describe("assertions", () => {
  it.effect("assertRowKeys and assertColumnTypes describe DuckDB's JS representations", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient()
      const rows = yield* client`
        select
          1::bigint as big,
          1.5::double as num,
          'x' as text,
          true as flag,
          [1, 2] as list,
          { a: 1 } as struct
      `
      const records = rows as ReadonlyArray<Record<string, unknown>>
      assertRowKeys(records, ["big", "num", "text", "flag", "list", "struct"])
      assertColumnTypes(records, {
        big: "bigint",
        num: "number",
        text: "string",
        flag: "boolean",
        list: "array",
        struct: "object"
      })
    }))

  it.effect("assertColumnTypes rejects a wrong representation", () =>
    Effect.sync(() => {
      assert.throws(() => assertColumnTypes([{ id: 1n }], { id: "number" }))
    }))

  it.effect("jsTypeOf distinguishes bigint, arrays, structs and blobs", () =>
    Effect.sync(() => {
      assert.strictEqual(jsTypeOf(null), "null")
      assert.strictEqual(jsTypeOf(1n), "bigint")
      assert.strictEqual(jsTypeOf([1]), "array")
      assert.strictEqual(jsTypeOf({ a: 1 }), "object")
      assert.strictEqual(jsTypeOf(new Uint8Array([1])), "uint8array")
      assert.strictEqual(jsTypeOf(new Date(0)), "date")
    }))

  it.effect("assertCompiled pins SQL text and bind order", () =>
    Effect.sync(() => {
      assertCompiled(sql`select * from t where id = ${1} and name = ${"x"}`, [
        "select * from t where id = ? and name = ?",
        [1, "x"]
      ])
    }))

  it.effect("assertSqlError reads the reason, retryability and raw DuckDB cause", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        const error = yield* captureFault(client, faults.catalog, database)
        assertSqlError(error, { reason: "SqlSyntaxError", retryable: false })
        assert.include(sqlErrorCauseMessage(error), "Catalog Error:")
      })
    ))
})

describe("faults", () => {
  it.effect("every in-process fault raises its declared DuckDB category", () =>
    Effect.forEach(
      Object.values(faults),
      (fault) =>
        withFileClient((client, database) =>
          Effect.map(captureFault(client, fault, database), (error) => {
            assert.include(
              sqlErrorCauseMessage(error),
              `${fault.category} Error:`,
              `${fault.name} should raise ${fault.category}`
            )
          })
        ),
      { discard: true }
    ))
})

describe("raw connection", () => {
  it.effect("rawConnection reports a connection error for an impossible path", () =>
    Effect.gen(function*() {
      const error = yield* rawConnection("/definitely/missing/directory/duckdb-test.duckdb").pipe(Effect.flip)
      assert.strictEqual(error.reason._tag, "ConnectionError")
    }))
})
