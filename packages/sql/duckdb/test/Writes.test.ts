/**
 * Bulk write contract: `insertQuery`, `COPY ... FROM` and the appender.
 */
import { DuckdbCopy, DuckdbInsert } from "@effect/sql-duckdb"
import { DuckdbAppenderError } from "@effect/sql-duckdb/DuckdbAppender"
import { DuckdbInsertError } from "@effect/sql-duckdb/DuckdbInsert"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { copyFromQuery, DuckdbCopyError } from "../src/internal/copy.ts"
import { assertRows, countRows, withClient, withFileClient } from "./utils.ts"

const captureInsertError = (f: () => unknown): DuckdbInsertError => {
  try {
    f()
  } catch (error) {
    if (error instanceof DuckdbInsertError) return error
    throw error
  }
  throw new Error("expected DuckdbInsertError")
}

const captureCopyError = (f: () => unknown): DuckdbCopyError => {
  try {
    f()
  } catch (error) {
    if (error instanceof DuckdbCopyError) return error
    throw error
  }
  throw new Error("expected DuckdbCopyError")
}

describe("insertQuery", () => {
  it.effect("inserts multiple rows in one statement and returns the RETURNING projection", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar, score double)`
        const returning = yield* client.insertQuery<{ readonly id: number }>({
          table: "people",
          values: [{ id: 1, name: "Ada", score: 9.5 }, { id: 2, name: "Bob", score: 7.25 }],
          returning: ["id"]
        })
        assertRows(returning, [{ id: 1 }, { id: 2 }])
        assertRows(
          yield* client`select id, name, score from people order by id`,
          [{ id: 1, name: "Ada", score: 9.5 }, { id: 2, name: "Bob", score: 7.25 }]
        )
      })
    ))

  it.effect("matches columns by name and fills NULL for omitted columns", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar, score double)`
        yield* client.insertQuery({
          table: "people",
          byName: true,
          values: [{ name: "Ada", id: 1 }, { id: 2, score: 3.5 }]
        })
        assertRows(yield* client`select id, name, score from people order by id`, [
          { id: 1, name: "Ada", score: null },
          { id: 2, name: null, score: 3.5 }
        ])
      })
    ))

  it.effect("applies OR IGNORE, OR REPLACE and both ON CONFLICT styles", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer primary key, name varchar)`
        yield* client`insert into people values (1, 'Ada')`
        yield* client.insertQuery({ table: "people", values: [{ id: 1, name: "Grace" }], or: "ignore" })
        assertRows(yield* client`select name from people`, [{ name: "Ada" }])
        yield* client.insertQuery({ table: "people", values: [{ id: 1, name: "Grace" }], or: "replace" })
        assertRows(yield* client`select name from people`, [{ name: "Grace" }])
        yield* client.insertQuery({
          table: "people",
          values: [{ id: 1, name: "ignored" }],
          onConflict: { action: "nothing", columns: ["id"] }
        })
        yield* client.insertQuery({
          table: "people",
          values: [{ id: 1, name: "Ada" }],
          onConflict: { action: "update", columns: ["id"], set: { name: "Ada" } }
        })
        assertRows(yield* client`select name from people`, [{ name: "Ada" }])
      })
    ))

  it.effect("compiles identifiers through the client compiler, including transforms", () =>
    withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client`create table people (id integer, first_name varchar)`
          yield* client.insertQuery({ table: "people", values: [{ id: 1, firstName: "Ada" }] })
          assertRows(yield* client`select id, first_name from people`, [{ id: 1, first_name: "Ada" }])
        }),
      { transformQueryNames: (name) => name === "firstName" ? "first_name" : name }
    ))

  it.effect("rejects a RETURNING name that tries to add SQL text", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar)`
        const exit = yield* client.insertQuery({
          table: "people",
          values: [{ id: 1, name: "Ada" }],
          returning: [`id"; drop table people; --`]
        }).pipe(Effect.exit)
        assert.strictEqual(exit._tag, "Failure")
        assert.strictEqual(yield* countRows(client, "people"), 0)
      })
    ))

  it("compiles positional, conflict and RETURNING shapes with bound parameters", () => {
    assert.deepStrictEqual(
      DuckdbInsert.insertQuery({ table: "people", values: [{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }] }),
      { sql: `insert into "people" ("id", "name") values (?, ?), (?, ?)`, params: [1, "Ada", 2, "Bob"] }
    )
    assert.deepStrictEqual(
      DuckdbInsert.insertQuery({
        table: "people",
        values: [{ id: 1, name: "Ada" }],
        onConflict: { action: "update", columns: ["id"], set: { name: "Grace" } },
        returning: ["id", `we"ird`]
      }),
      {
        sql:
          `insert into "people" ("id", "name") values (?, ?) on conflict ("id") do update set "name" = ? returning "id", "we""ird"`,
        params: [1, "Ada", "Grace"]
      }
    )
  })

  it("rejects invalid options before any SQL reaches the engine", () => {
    const options: ReadonlyArray<readonly [DuckdbInsert.DuckdbInsertOptions, string]> = [
      [{ table: "t", values: [] }, "EmptyValues"],
      [{ table: "t", values: [{ id: 1 }, { id: 2, name: "x" }] }, "UnknownColumn"],
      [{ table: "t", values: [{ id: 1, name: "x" }, { id: 2 }] }, "MissingColumn"],
      [{ table: "t", values: [{ id: 1 }], or: "ignore", onConflict: { action: "nothing" } }, "ConflictingOptions"],
      [{ table: "t", values: [{ id: 1 }], returning: [] }, "InvalidOption"]
    ]
    for (const [insert, reason] of options) {
      assert.strictEqual(captureInsertError(() => DuckdbInsert.insertQuery(insert)).reason, reason)
    }
  })
})

describe("copyFrom", () => {
  it.effect("loads a CSV file and keeps a SQL-looking path a path", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar)`
        const file = join(database.directory, "people.csv")
        yield* Effect.promise(() => writeFile(file, "id;name\n1;Ada\n2;Bob\n"))
        yield* DuckdbCopy.copyFrom(client, {
          table: "people",
          from: file,
          format: "csv",
          header: true,
          options: { delim: ";" }
        })
        assertRows(yield* client`select id, name from people order by id`, [
          { id: 1, name: "Ada" },
          { id: 2, name: "Bob" }
        ])

        const evil = join(database.directory, `evil'); drop table people; --.csv`)
        yield* Effect.promise(() => writeFile(evil, "id,name\n3,Cyd\n"))
        yield* DuckdbCopy.copyFrom(client, { table: "people", from: evil, format: "csv", header: true })
        assertRows(yield* client`select id from people order by id`, [{ id: 1 }, { id: 2 }, { id: 3 }])
      })
    ))

  it("quotes the target and rejects invalid sources and options", () => {
    assert.strictEqual(
      copyFromQuery({ table: "main.people", from: "/tmp/in.csv", format: "csv" }).sql,
      `copy "main"."people" from ? (format csv)`
    )
    assert.strictEqual(captureCopyError(() => copyFromQuery({ table: "t", from: "" })).reason, "EmptySource")
    assert.strictEqual(
      captureCopyError(() =>
        copyFromQuery({ table: "t", from: "/tmp/in.csv", options: { "delim; drop table t; --": ";" } })
      ).reason,
      "InvalidOption"
    )
    assert.strictEqual(
      captureCopyError(() => copyFromQuery({ table: "t", from: "/tmp/in.csv", format: "exe" as never })).reason,
      "InvalidFormat"
    )
  })
})

describe("withAppender", () => {
  it.effect("buffers rows, applies undefined as the default and null as NULL, and flushes on close", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer, label varchar default 'default')`
        yield* client.withAppender("t", (appender) =>
          Effect.gen(function*() {
            assert.strictEqual(appender.columnCount, 2)
            yield* appender.append([1, undefined])
            yield* appender.append([2, null])
            assert.strictEqual(appender.pendingRows(), 2)
            assert.strictEqual(yield* appender.flush, 2)
          }))
        assertRows(yield* client`select id, label from t order by id`, [
          { id: 1, label: "default" },
          { id: 2, label: null }
        ])
      })
    ))

  it.effect("rejects a row with the wrong column count", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer, name varchar)`
        const error = yield* client.withAppender("t", (appender) =>
          Effect.gen(function*() {
            yield* appender.append([1, "Ada"])
            return yield* appender.append([2])
          })).pipe(Effect.flip)
        assert.instanceOf(error, DuckdbAppenderError)
        assert.strictEqual(error.reason, "ColumnCount")
      })
    ))

  it.effect("commits with the surrounding transaction and rolls back with it", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table t (id integer)`
        yield* client.withTransaction(client.withAppender("t", (appender) => appender.append([1])))
        assertRows(yield* client`select id from t`, [{ id: 1 }])

        const exit = yield* client.withTransaction(Effect.gen(function*() {
          yield* client.withAppender("t", (appender) => appender.appendAll([[2], [3]]))
          return yield* Effect.fail(new Error("rollback"))
        })).pipe(Effect.exit)
        assert.strictEqual(exit._tag, "Failure")
        assertRows(yield* client`select id from t`, [{ id: 1 }])
      })
    ))
})
