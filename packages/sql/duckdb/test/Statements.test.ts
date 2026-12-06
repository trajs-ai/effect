/**
 * Template compilation and statement execution: placeholders, identifiers,
 * parameter types, prepared versus unprepared execution and statement
 * boundaries. Every statement is compiled and executed through a real
 * `DuckdbClient`.
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { assertRows, assertSqlError, withClient } from "./utils.ts"

describe("statement compilation", () => {
  it.effect("uses ? as the canonical placeholder and keeps every bind in template order", () =>
    withClient((client) =>
      Effect.sync(() => {
        assert.deepStrictEqual(
          client`select ${1} as first, ${"two"} as second, ${true} as third, ${1} as again`.compile(),
          ["select ? as first, ? as second, ? as third, ? as again", [1, "two", true, 1]]
        )
        assert.deepStrictEqual(client.unsafe("select $1 as a, $2 as b", [1, 2]).compile(), [
          "select $1 as a, $2 as b",
          [1, 2]
        ])
        assert.deepStrictEqual(client.unsafe("select $name as a", [7]).compile(), ["select $name as a", [7]])
      })
    ))

  it.effect("quotes identifiers per dot segment", () =>
    withClient((client) =>
      Effect.sync(() => {
        assert.deepStrictEqual(
          client`select ${client(`weird"name`)} from ${client("app.MixedCase")}`.compile(),
          [`select "weird""name" from "app"."MixedCase"`, []]
        )
      })
    ))

  it.effect("applies the query-name transform unless the raw SQL is requested", () =>
    withClient(
      (client) =>
        Effect.sync(() => {
          assert.deepStrictEqual(client`select ${client("name")}`.compile(), [`select "t_name"`, []])
          assert.deepStrictEqual(client`select ${client("name")}`.compile(true), [`select "name"`, []])
        }),
      { transformQueryNames: (name) => `t_${name}` }
    ))

  it.effect("expands the shared insert, update, updateValues and in helpers", () =>
    withClient((client) =>
      Effect.sync(() => {
        assert.deepStrictEqual(
          client`insert into ${client("people")} ${client.insert([{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }])}`
            .compile(),
          [`insert into "people" ("id","name") VALUES (?,?),(?,?)`, [1, "Ada", 2, "Bob"]]
        )
        assert.deepStrictEqual(
          client`update ${client("people")} set ${client.update({ name: "Ada", score: 9.5 })} where id = ${1}`
            .compile(),
          [`update "people" set "name" = ?, "score" = ? where id = ?`, ["Ada", 9.5, 1]]
        )
        assert.deepStrictEqual(
          client`update ${client("people")} set name = changes.name from ${
            client.updateValues([{ id: 1, name: "Ada" }], "changes")
          } where people.id = changes.id`.compile(),
          [
            `update "people" set name = changes.name from (values (?,?)) AS "changes"("id","name") where people.id = changes.id`,
            [1, "Ada"]
          ]
        )
        assert.deepStrictEqual(
          client`select * from people where id in ${client.in([1, 2])}`.compile(),
          ["select * from people where id in (?,?)", [1, 2]]
        )
        assert.deepStrictEqual(
          client`select * from people where id in ${client.in([])}`.compile(),
          ["select * from people where id in (SELECT NULL WHERE 1=0)", []]
        )
      })
    ))
})

describe("execution", () => {
  it.effect("round-trips templates, helpers and inferred primitive parameter types", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar, score double)`
        yield* client`insert into people ${
          client.insert([{ id: 1, name: "Ada", score: 9.5 }, {
            id: 2,
            name: "Bob",
            score: 7.25
          }])
        }`
        assertRows(
          yield* client`select id, name, score from people where name = ${"Ada"}`,
          [{ id: 1, name: "Ada", score: 9.5 }]
        )

        yield* client`update people set ${client.update({ score: 10 })} where id = ${1}`
        assertRows(yield* client`select score from people where id = ${1}`, [{ score: 10 }])

        assertRows(yield* client`select id from people where id in ${client.in([2, 3])}`, [{ id: 2 }])

        assertRows(
          yield* client`select
            typeof(${1}) as integer_value,
            typeof(${1.5}) as double_value,
            typeof(${true}) as boolean_value,
            typeof(${42n}) as huge_integer_value,
            typeof(${"x"}) as string_value`,
          [{
            integer_value: "INTEGER",
            double_value: "DOUBLE",
            boolean_value: "BOOLEAN",
            huge_integer_value: "HUGEINT",
            string_value: "VARCHAR"
          }]
        )
      })
    ))

  it.effect("runs updateValues as an update ... from and an empty in list as no match", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table people (id integer, name varchar)`
        yield* client`insert into people values (1, 'Ada'), (2, 'Bob')`
        yield* client`update people set name = changes.name from ${
          client.updateValues([{ id: 1, name: "Grace" }], "changes")
        } where people.id = changes.id`
        assertRows(yield* client`select id, name from people order by id`, [
          { id: 1, name: "Grace" },
          { id: 2, name: "Bob" }
        ])
        assertRows(yield* client`select id from people where id in ${client.in([])}`, [])
      })
    ))

  it.effect("binds a Date to a cast type and rejects values DuckDB cannot type", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const date = new Date("2020-01-02T03:04:05.678Z")
        assertRows(yield* client`select strftime(${date}::timestamp, '%Y-%m-%d %H:%M:%S') as value`, [
          { value: "2020-01-02 03:04:05" }
        ])

        for (const value of [new Date(), [1, 2], { a: 1 }, new Uint8Array([1])]) {
          const error = yield* client`select ${value} as value`.pipe(Effect.flip)
          assertSqlError(error, {
            reason: "UnknownError",
            retryable: false,
            messageIncludes: "requires an explicit DuckDB type"
          })
        }
      })
    ))

  it.effect("rejects multiple statements unless the script runs unprepared", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const error = yield* client.unsafe("select 1 as a; select 2 as b").pipe(Effect.flip)
        assertSqlError(error, { reason: "SqlSyntaxError", retryable: false, messageIncludes: "multiple" })

        assertRows(
          yield* client.unsafe(
            "create table scripted (id integer); insert into scripted values (1); select count(*) as total from scripted"
          ).unprepared,
          [{ total: 1n }]
        )

        // Semicolons inside literals, comments, quoted identifiers and E-strings are not separators.
        for (
          const statement of [
            "select ';' as value",
            "select 'a'';b' as value",
            "select 1 as \"a;b\"",
            "select 1 -- ; not a separator",
            "select 1 /* ; not a separator */ + 1",
            "select $$;$$ as value",
            String.raw`select E'it\'s; fine' as value`
          ]
        ) {
          assert.lengthOf(yield* client.unsafe(statement), 1, statement)
        }
      })
    ))

  it.effect("quotes every segment of a nested-schema identifier", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create schema finance`
        yield* client`create schema finance.reports`
        yield* client`create table finance.reports.q1 (amount integer)`
        yield* client`insert into finance.reports.q1 values (${5}), (${7})`

        assertRows(yield* client`select amount from ${client("memory.finance.reports.q1")} order by amount`, [
          { amount: 5 },
          { amount: 7 }
        ])
      })
    ))
})
