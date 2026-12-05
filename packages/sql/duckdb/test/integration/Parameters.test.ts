/**
 * Integration coverage for compiled SQL against a real in-memory DuckDB.
 *
 * **Details**
 *
 * These cases exercise the pair the compiler and the connection own together:
 * the SQL text that reaches DuckDB, the bind order, parameter type inference,
 * value encoding, and the single-statement rule. They use the shared fixtures
 * instead of building a database by hand, so every test opens one isolated
 * instance and lets the scope close it.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { assertRows, assertSqlError, withClient } from "../utils/index.ts"
import type { TestClient } from "../utils/index.ts"

const seedPeople = Effect.fnUntraced(function*(client: TestClient) {
  yield* client`create table people (id integer, name varchar, score double)`
  yield* client`insert into people values (${1}, ${"Ada"}, ${9.5}), (${2}, ${"Bob"}, ${7.25})`
})

it.effect("round-trips a sql template with positional binds", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* seedPeople(client)
      assertRows(
        yield* client`select id, name, score from people where name = ${"Ada"}`,
        [{ id: 1, name: "Ada", score: 9.5 }]
      )
    })
  ))

it.effect("keeps the canonical ? placeholder for every bind", () =>
  withClient((client) =>
    Effect.gen(function*() {
      assert.deepStrictEqual(
        client`select ${1} as a, ${"b"} as b`.compile(),
        ["select ? as a, ? as b", [1, "b"]]
      )
      assertRows(yield* client`select ${1} as a, ${"b"} as b`, [{ a: 1, b: "b" }])
    })
  ))

it.effect("executes $1 and $name placeholders that appear in raw SQL", () =>
  withClient((client) =>
    Effect.gen(function*() {
      assertRows(yield* client.unsafe("select $1 as value", [7]), [{ value: 7 }])
      assertRows(yield* client.unsafe("select $name as value", [7]), [{ value: 7 }])
    })
  ))

it.effect("expands sql.insert for a multi-row insert", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* client`create table people (id integer, name varchar)`
      yield* client`insert into people ${
        client.insert([
          { id: 1, name: "Ada" },
          { id: 2, name: "Bob" }
        ])
      }`
      assertRows(
        yield* client`select id, name from people order by id`,
        [{ id: 1, name: "Ada" }, { id: 2, name: "Bob" }]
      )
    })
  ))

it.effect("expands sql.update for a single row", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* seedPeople(client)
      yield* client`update people set ${client.update({ name: "Ada Lovelace", score: 10 })} where id = ${1}`
      assertRows(
        yield* client`select name, score from people where id = ${1}`,
        [{ name: "Ada Lovelace", score: 10 }]
      )
    })
  ))

it.effect("expands sql.updateValues into an UPDATE ... FROM source", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* seedPeople(client)
      yield* client`update people set score = changes.score from ${
        client.updateValues([{ id: 1, score: 1.5 }, { id: 2, score: 2.5 }], "changes")
      } where people.id = changes.id`
      assertRows(
        yield* client`select id, score from people order by id`,
        [{ id: 1, score: 1.5 }, { id: 2, score: 2.5 }]
      )
    })
  ))

it.effect("expands an IN list and an empty list", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* seedPeople(client)
      assertRows(
        yield* client`select id from people where id in ${client.in([2, 3])} order by id`,
        [{ id: 2 }]
      )
      assertRows(
        yield* client`select id from people where id in ${client.in([])}`,
        []
      )
    })
  ))

it.effect("quotes schema-qualified identifiers and preserves case", () =>
  withClient((client) =>
    Effect.gen(function*() {
      yield* client`create schema app`
      yield* client`create table app.things (${client("CamelCase")} integer)`
      yield* client`insert into app.things (${client("CamelCase")}) values (${1})`
      assertRows(
        yield* client`select ${client("CamelCase")} from ${client("app.things")}`,
        [{ CamelCase: 1 }]
      )
    })
  ))

it.effect("rejects a compiled statement that contains multiple statements", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client.unsafe("select 1 as a; select 2 as b").pipe(Effect.flip)
      assertSqlError(error, {
        reason: "SqlSyntaxError",
        retryable: false,
        messageIncludes: "multiple"
      })
    })
  ))

it.effect("runs a multi-statement script through unprepared execution", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const rows = yield* client.unsafe(
        "create table scripted (id integer); insert into scripted values (1); select count(*) as total from scripted"
      ).unprepared
      assertRows(rows, [{ total: 1n }])
    })
  ))

it.effect("does not split on semicolons inside literals or comments", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const statements: ReadonlyArray<string> = [
        "select 1;",
        "select ';' as value",
        "select 'a'';b' as value",
        "select 1 as \"a;b\"",
        "select 1 -- ; not a separator",
        "select 1 /* ; not a separator */ + 1",
        "select $$;$$ as value",
        "select $tag$; $tag$ as value"
      ]
      for (const statement of statements) {
        assert.isAtLeast((yield* client.unsafe(statement)).length, 1, statement)
      }
    })
  ))

it.effect("accepts an E-string literal with an escaped quote and a semicolon", () =>
  withClient((client) =>
    Effect.gen(function*() {
      assertRows(
        yield* client.unsafe(String.raw`SELECT E'it\'s; fine' AS s`),
        [{ s: "it's; fine" }]
      )
    })
  ))

it.effect("accepts an E-string literal in a parameterized statement", () =>
  withClient((client) =>
    Effect.gen(function*() {
      assertRows(
        yield* client.unsafe(String.raw`SELECT E'it\'s; fine' AS s, $1 AS n`, [7]),
        [{ s: "it's; fine", n: 7 }]
      )
    })
  ))

it.effect("lets DuckDB infer the type of primitive parameters", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const rows = yield* client`select
        typeof(${1}) as integer_value,
        typeof(${1.5}) as double_value,
        typeof(${true}) as boolean_value,
        typeof(${42n}) as huge_integer_value,
        typeof(${"x"}) as string_value`
      assertRows(rows, [{
        integer_value: "INTEGER",
        double_value: "DOUBLE",
        boolean_value: "BOOLEAN",
        huge_integer_value: "HUGEINT",
        string_value: "VARCHAR"
      }])
    })
  ))

it.effect("binds a Date to the temporal column type DuckDB inferred", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const date = new Date("2020-01-02T03:04:05.678Z")
      yield* client`create table moments (
        d date,
        ts timestamp,
        ts_s timestamp_s,
        ts_ms timestamp_ms,
        ts_ns timestamp_ns,
        tstz timestamptz
      )`
      yield* client`insert into moments values (${date}, ${date}, ${date}, ${date}, ${date}, ${date})`
      const rows = yield* client`select
        strftime(d, '%Y-%m-%d') as d_text,
        strftime(ts, '%Y-%m-%d %H:%M:%S.%g') as ts_text,
        strftime(ts_s, '%Y-%m-%d %H:%M:%S') as ts_s_text,
        strftime(ts_ms, '%Y-%m-%d %H:%M:%S.%g') as ts_ms_text,
        strftime(ts_ns, '%Y-%m-%d %H:%M:%S.%g') as ts_ns_text,
        strftime(tstz AT TIME ZONE 'UTC', '%Y-%m-%d %H:%M:%S.%g') as tstz_text
      from moments`
      assertRows(rows, [{
        d_text: "2020-01-02",
        ts_text: "2020-01-02 03:04:05.678",
        ts_s_text: "2020-01-02 03:04:05",
        ts_ms_text: "2020-01-02 03:04:05.678",
        ts_ns_text: "2020-01-02 03:04:05.678",
        tstz_text: "2020-01-02 03:04:05.678"
      }])
    })
  ))

it.effect("binds a Date when an explicit cast supplies its type", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const date = new Date("2020-01-02T03:04:05.678Z")
      const rows = yield* client`select ${date}::timestamp as value`
      const value = (rows[0] as { readonly value: Date }).value
      assert.instanceOf(value, Date)
      assert.strictEqual(value.getTime(), date.getTime())
    })
  ))

it.effect("reports the engine's parser error when a typed value cannot be inferred from bad SQL", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client`SELEC ${new Date(0)} AS d`.pipe(Effect.flip)
      assertSqlError(error, {
        reason: "SqlSyntaxError",
        retryable: false,
        messageIncludes: "Parser"
      })
      assert.notInclude(String(error.message), "requires an explicit DuckDB type")
    })
  ))

it.effect("fails with a readable error when a value needs a type DuckDB could not infer", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client`select ${new Date("2020-01-02T03:04:05.678Z")} as value`.pipe(Effect.flip)
      assertSqlError(error, {
        reason: "UnknownError",
        retryable: false,
        messageIncludes: "requires an explicit DuckDB type"
      })
      assert.include(String(error.message), "cast the parameter")
    })
  ))

it.effect("rejects a Date that cannot be converted to the inferred type", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client`select ${new Date("2020-01-02T03:04:05.678Z")}::varchar as value`.pipe(Effect.flip)
      assertSqlError(error, {
        reason: "UnknownError",
        retryable: false,
        messageIncludes: "expected a string"
      })
    })
  ))

it.effect("rejects an invalid Date", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client`select ${new Date(Number.NaN)}::timestamp as value`.pipe(Effect.flip)
      assertSqlError(error, {
        reason: "UnknownError",
        retryable: false,
        messageIncludes: "invalid"
      })
    })
  ))

it.effect("points at sql.in when an array reaches a bind placeholder", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const error = yield* client`select ${[1, 2, 3]} as value`.pipe(Effect.flip)
      assertSqlError(error, {
        reason: "UnknownError",
        retryable: false,
        messageIncludes: "requires an explicit DuckDB type"
      })
    })
  ))

it.effect("rejects structured values that need the wider type codec", () =>
  withClient((client) =>
    Effect.gen(function*() {
      for (const value of [{ a: 1 }, new Uint8Array([1, 2])]) {
        const error = yield* client`select ${value} as value`.pipe(Effect.flip)
        assertSqlError(error, {
          reason: "UnknownError",
          retryable: false,
          messageIncludes: "requires an explicit DuckDB type"
        })
      }
    })
  ))
