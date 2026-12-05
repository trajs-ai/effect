/**
 * Integration coverage for `client.insertQuery` against a real DuckDB.
 *
 * **Details**
 *
 * The cases assert the semantics that matter for bulk writes: every row lands,
 * `BY NAME` aligns columns, both conflict styles behave as declared, parameter
 * encoding handles non-scalar types, and a failed batch leaves no partial rows.
 *
 * @since 4.0.0
 */
import { DuckdbInsert } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { assertRows, withClient } from "../utils/index.ts"

describe("DuckdbClient.insertQuery", () => {
  it.effect("inserts multiple rows in one statement", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar, score double)`
        yield* client.insertQuery({
          table: "people",
          values: [
            { id: 1, name: "Ada", score: 9.5 },
            { id: 2, name: "Bob", score: 7.25 }
          ]
        })
        assertRows(
          yield* client`select id, name, score from people order by id`,
          [{ id: 1, name: "Ada", score: 9.5 }, { id: 2, name: "Bob", score: 7.25 }]
        )
      })
    ))

  it.effect("matches columns by name with BY NAME", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar, score double)`
        yield* client.insertQuery({
          table: "people",
          byName: true,
          values: [
            { name: "Ada", id: 1 },
            { id: 2, score: 3.5 }
          ]
        })
        assertRows(
          yield* client`select id, name, score from people order by id`,
          [{ id: 1, name: "Ada", score: null }, { id: 2, name: null, score: 3.5 }]
        )
      })
    ))

  it.effect("keeps the existing row with OR IGNORE", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer primary key, name varchar)`
        yield* client`insert into people values (1, 'Ada')`
        yield* client.insertQuery({ table: "people", values: [{ id: 1, name: "Grace" }], or: "ignore" })
        assertRows(yield* client`select id, name from people`, [{ id: 1, name: "Ada" }])
      })
    ))

  it.effect("overwrites the existing row with OR REPLACE", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer primary key, name varchar)`
        yield* client`insert into people values (1, 'Ada')`
        yield* client.insertQuery({ table: "people", values: [{ id: 1, name: "Grace" }], or: "replace" })
        assertRows(yield* client`select id, name from people`, [{ id: 1, name: "Grace" }])
      })
    ))

  it.effect("applies ON CONFLICT DO NOTHING and DO UPDATE", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer primary key, name varchar, score double)`
        yield* client`insert into people values (1, 'Ada', 9.5)`
        yield* client.insertQuery({
          table: "people",
          values: [{ id: 1, name: "ignored", score: 0 }],
          onConflict: { action: "nothing", columns: ["id"] }
        })
        assertRows(yield* client`select name from people where id = 1`, [{ name: "Ada" }])

        yield* client.insertQuery({
          table: "people",
          values: [{ id: 1, name: "Grace", score: 10 }],
          onConflict: { action: "update", columns: ["id"], set: { name: "Grace", score: 10 } }
        })
        assertRows(yield* client`select name, score from people where id = 1`, [{ name: "Grace", score: 10 }])
      })
    ))

  it.effect("returns the RETURNING projection", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar)`
        const rows = yield* client.insertQuery<{ id: number }>({
          table: "people",
          values: [{ id: 7, name: "Ada" }, { id: 8, name: "Bob" }],
          returning: `"id"`
        })
        assertRows(rows, [{ id: 7 }, { id: 8 }])
      })
    ))

  it.effect("encodes DATE, TIMESTAMP, DECIMAL, UUID, LIST and STRUCT parameters", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table typed (
          id integer,
          day date,
          ts timestamp,
          amount decimal(10, 2),
          uid uuid,
          tags varchar[],
          info struct(n integer, s varchar)
        )`
        yield* client.insertQuery({
          table: "typed",
          values: [{
            id: 1,
            day: new Date(Date.UTC(2026, 11, 5)),
            ts: new Date(Date.UTC(2026, 11, 5, 12, 34, 56)),
            amount: "12345.67",
            uid: "0f8fad5b-d9cb-469f-a165-70867728950e",
            tags: ["a", "b"],
            info: { n: 42, s: "answer" }
          }]
        })
        assertRows(
          yield* client`select
            id,
            day::varchar as day,
            strftime(ts, '%Y-%m-%d %H:%M:%S') as ts,
            amount::varchar as amount,
            uid::varchar as uid,
            tags,
            info
          from typed`,
          [{
            id: 1,
            day: "2026-12-05",
            ts: "2026-12-05 12:34:56",
            amount: "12345.67",
            uid: "0f8fad5b-d9cb-469f-a165-70867728950e",
            tags: ["a", "b"],
            info: { n: 42, s: "answer" }
          }]
        )
      })
    ))

  it.effect("exposes a standalone insert effect for use inside larger programs", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar)`
        const inserted = yield* DuckdbInsert.insert(client, {
          table: "people",
          values: [{ id: 1, name: "Ada" }],
          returning: `"id"`
        })
        assertRows(inserted, [{ id: 1 }])
      })
    ))

  it.effect("leaves no rows when a multi-row statement conflicts mid-batch", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer primary key, name varchar)`
        const exit = yield* client.insertQuery({
          table: "people",
          values: [
            { id: 1, name: "Ada" },
            { id: 1, name: "duplicate" }
          ]
        }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assertRows(yield* client`select id from people`, [])
      })
    ))

  it.effect("rolls back a batch that follows an earlier insert in a transaction", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer primary key, name varchar)`
        const exit = yield* client.withTransaction(
          Effect.gen(function*() {
            yield* client.insertQuery({ table: "people", values: [{ id: 1, name: "Ada" }] })
            yield* client.insertQuery({
              table: "people",
              values: [{ id: 2, name: "Bob" }, { id: 2, name: "duplicate" }]
            })
          })
        ).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assertRows(yield* client`select id from people`, [])
      })
    ))
})
