/**
 * Regression coverage for the DuckDB 2.0 upgrade checks that are observable
 * through this driver (knowledge base §10).
 *
 * **Details**
 *
 * Each case pins an engine behavior the driver depends on, so a DuckDB or
 * `@duckdb/node-api` upgrade that changes it fails here instead of surprising
 * an application. Transaction invalidation, `SAVEPOINT` and migration locking
 * live in `Transactions.test.ts`; this file covers the remaining checks:
 * storage compatibility, multi-statement scripts, `MERGE` / `UPDATE ... FROM`,
 * `SHOW` versus `DESCRIBE`, lambda syntax, PEG parser semantics, untyped
 * `NULL`, identifier case and division by zero.
 *
 * The 1.x readability of storage version 69 cannot be tested from this
 * repository (it would need a second engine version); the setting is pinned and
 * the manual check stays in the upgrade notes.
 *
 * @since 4.0.0
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { withClient } from "../utils/index.ts"

type Row = Record<string, unknown>

const captureError = <A, R>(effect: Effect.Effect<A, SqlError, R>): Effect.Effect<SqlError, never, R> =>
  Effect.matchEffect(effect, {
    onFailure: (error) => Effect.succeed(error),
    onSuccess: () => Effect.die("expected the statement to fail")
  })

const causeMessage = (error: SqlError): string => {
  const cause = (error.reason as { readonly cause?: unknown }).cause
  return cause instanceof Error ? cause.message : String(cause ?? error.message)
}

describe("DuckDB 2.0 upgrade checks", () => {
  it.effect("U1: new databases default to the latest storage compatibility version", () =>
    Effect.gen(function*() {
      const [defaults] = yield* withClient((client) =>
        client.unsafe<{ v: string }>("select current_setting('storage_compatibility_version') as v")
      )
      assert.strictEqual(defaults.v, "latest")

      const [pinned] = yield* withClient(
        (client) => client.unsafe<{ v: string }>("select current_setting('storage_compatibility_version') as v"),
        { storageCompatibilityVersion: "v1.0.0" }
      )
      assert.strictEqual(pinned.v, "v1.0.0", "the client option reaches the engine setting")
    }))

  it.effect("U3: a multi-statement script commits statement by statement", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const error = yield* captureError(
          client.unsafe("create table partial_rows (id integer); insert into partial_rows values (1); select 1 // 0")
            .unprepared
        )
        assert.include(causeMessage(error), "Division by zero")
        assert.deepStrictEqual(
          yield* client`select id from partial_rows`,
          [{ id: 1 }],
          "the first two statements committed before the third failed"
        )
      })
    ))

  it.effect("U5: MERGE INTO and UPDATE ... FROM keep one target row per match batch", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table target (id integer primary key, v integer)`
        yield* client`insert into target values (${1}, ${0})`
        yield* client`create table incoming (id integer, v integer)`
        yield* client`insert into incoming values (${1}, ${1}), (${1}, ${2})`

        // 2.0.0 turned a multi-row match into an error; 2.0.1 reverted that.
        yield* client`merge into target using incoming s on target.id = s.id
          when matched then update set v = s.v`
        assert.deepStrictEqual(yield* client`select id, count(*)::integer as n from target group by id`, [
          { id: 1, n: 1 }
        ])

        yield* client`update target set v = s.v from incoming s where target.id = s.id`
        assert.deepStrictEqual(yield* client`select id, count(*)::integer as n from target group by id`, [
          { id: 1, n: 1 }
        ])
      })
    ))

  it.effect("U6: SHOW tables still works and DESCRIBE reports the column contract", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table ShowMe (Id integer)`
        assert.deepStrictEqual(
          yield* client.unsafe<Row>("show tables"),
          [{ name: "ShowMe" }],
          "SHOW is deprecated but still readable"
        )
        const [column] = yield* client.unsafe<Row>("describe ShowMe")
        assert.strictEqual(column.column_name, "Id")
        assert.strictEqual(column.column_type, "INTEGER")
      })
    ))

  it.effect("U7: the deprecated arrow lambda is rejected and lambda syntax is accepted", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const error = yield* captureError(client.unsafe("select list_transform([1, 2], x -> x + 1)").unprepared)
        assert.include(causeMessage(error), "Deprecated lambda arrow")

        assert.deepStrictEqual(
          yield* client.unsafe<Row>("select list_transform([1, 2], lambda x: x + 1) as transformed"),
          [{ transformed: [2, 3] }]
        )
      })
    ))

  it.effect("U8: PEG parser semantics for ~, factorial and blob/bitstring literals", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const [row] = yield* client.unsafe<Row>(`select
          'abc' ~ 'b' as partial,
          2 * 3! as factorial,
          typeof(X'01') as blob_type,
          typeof(B'01') as bit_type,
          X'01' as blob`)
        assert.strictEqual(row.partial, true, "~ is a partial match in 2.0")
        assert.strictEqual(Number(row.factorial as bigint), 12, "factorial binds tighter than *")
        assert.strictEqual(row.blob_type, "BLOB")
        assert.strictEqual(row.bit_type, "BIT", "B'...' produces a BIT value on 2.0.1")
        assert.deepStrictEqual(Array.from(row.blob as Uint8Array), [1])
      })
    ))

  it.effect("U9: an untyped NULL column reports the NULL type and reads as null", () =>
    withClient((client) =>
      Effect.gen(function*() {
        yield* client`create table untyped as select null as x`
        const [column] = yield* client.unsafe<Row>("describe untyped")
        assert.strictEqual(column.column_type, "\"NULL\"")
        assert.deepStrictEqual(yield* client`select x from untyped`, [{ x: null }])
      })
    ))

  it.effect("U10: preserve_identifier_case is a string setting that folds unquoted names", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const [defaults] = yield* client.unsafe<{ v: string }>(
          "select current_setting('preserve_identifier_case') as v"
        )
        assert.strictEqual(defaults.v, "preserve_case")

        yield* client.unsafe("set preserve_identifier_case = 'lowercase'").unprepared
        yield* client.unsafe("create table MixedName (CamelCol integer)").unprepared
        assert.deepStrictEqual(
          yield* client.unsafe<Row>("select table_name from duckdb_tables() where table_name ilike 'mixedname'"),
          [{ table_name: "mixedname" }]
        )
        const [column] = yield* client.unsafe<Row>("describe mixedname")
        assert.strictEqual(column.column_name, "camelcol")
      })
    ))

  it.effect("U12: // and % by zero raise, while / returns infinity", () =>
    withClient((client) =>
      Effect.gen(function*() {
        assert.include(causeMessage(yield* captureError(client.unsafe("select 1 // 0").unprepared)), "Division by zero")
        assert.include(causeMessage(yield* captureError(client.unsafe("select 1 % 0").unprepared)), "Division by zero")
        assert.deepStrictEqual(
          yield* client.unsafe<Row>("select 1.0 / 0.0 as d"),
          [{ d: Infinity }],
          "/ still follows IEEE 754"
        )
      })
    ))
})
