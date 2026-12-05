/**
 * Integration coverage for `COPY ... FROM` helpers.
 *
 * @since 4.0.0
 */
import { DuckdbCopy } from "@effect/sql-duckdb"
import { DuckdbCopyError } from "@effect/sql-duckdb/DuckdbCopy"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { assertRows, withFileClient } from "../utils/index.ts"

const captureCopyError = (f: () => unknown): DuckdbCopyError => {
  try {
    f()
  } catch (cause) {
    if (cause instanceof DuckdbCopyError) return cause
    throw cause
  }
  throw new Error("expected DuckdbCopyError")
}

describe("DuckdbCopy.copyFrom", () => {
  it.effect("imports a CSV file with a header and a custom delimiter", () =>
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
        assertRows(
          yield* client`select id, name from people order by id`,
          [{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }]
        )
      })
    ))

  it.effect("imports JSON and Parquet files", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar)`
        const json = join(database.directory, "people.json")
        const parquet = join(database.directory, "people.parquet")
        yield* Effect.promise(() => writeFile(json, `{"id":1,"name":"Ada"}\n{"id":2,"name":"Bob"}\n`))
        yield* DuckdbCopy.copyFrom(client, { table: "people", from: json, format: "json" })
        yield* client.unsafe(`copy (select 3 as id, 'Grace' as name) to ? (format parquet)`, [parquet])
        yield* DuckdbCopy.copyFrom(client, { table: "people", from: parquet })
        assertRows(
          yield* client`select id, name from people order by id`,
          [{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }, { id: 3, name: "Grace" }]
        )
      })
    ))

  it.effect("binds the path, so quotes and SQL in a filename stay a path", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar)`
        const file = join(database.directory, `evil'); drop table people; --.csv`)
        yield* Effect.promise(() => writeFile(file, "id,name\n1,Ada\n"))
        yield* DuckdbCopy.copyFrom(client, { table: "people", from: file, format: "csv", header: true })
        assertRows(yield* client`select id, name from people`, [{ id: 1, name: "Ada" }])
      })
    ))

  it("quotes a dotted table name per segment", () => {
    assert.strictEqual(
      DuckdbCopy.copyFromQuery({ table: "main.people", from: "/tmp/in.csv", format: "csv" }).sql,
      `copy "main"."people" from ? (format csv)`
    )
  })

  it("rejects an empty source", () => {
    assert.strictEqual(
      captureCopyError(() => DuckdbCopy.copyFromQuery({ table: "t", from: "" })).reason,
      "EmptySource"
    )
  })

  it("rejects an option key that is not a plain identifier", () => {
    assert.strictEqual(
      captureCopyError(() =>
        DuckdbCopy.copyFromQuery({
          table: "t",
          from: "/tmp/in.csv",
          options: { "delim; drop table t; --": ";" }
        })
      ).reason,
      "InvalidOption"
    )
  })

  it("rejects an unknown format", () => {
    assert.strictEqual(
      captureCopyError(() => DuckdbCopy.copyFromQuery({ table: "t", from: "/tmp/in.csv", format: "exe" as never }))
        .reason,
      "InvalidFormat"
    )
  })
})
