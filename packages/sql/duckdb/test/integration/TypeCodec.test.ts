/**
 * Integration tests for the type codecs: every row of the knowledge-base type
 * table (§5) is written to a real in-memory DuckDB and read back in all three
 * representations (`js`, `json`, `raw`).
 *
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as SqlSchema from "effect/sql/SqlSchema"
import { sqlErrorCauseMessage, withClient, withRawConnection } from "../utils/index.ts"

const representations = ["js", "json", "raw"] as const

type Representation = (typeof representations)[number]

const canonical = (value: unknown): unknown => {
  if (typeof value === "bigint") return `${value}n`
  if (value instanceof Uint8Array) return `bytes(${Array.from(value).join(",")})`
  if (value instanceof Date) return `date(${value.toISOString()})`
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, canonical(entry)]))
  }
  return value
}

type Constructor = new(...args: Array<never>) => unknown

interface TypeCase {
  readonly name: string
  readonly sqlType: string
  readonly value: unknown
  readonly js: unknown
  readonly json: unknown
  readonly rawClass?: unknown
  readonly assertJson?: (value: unknown) => void
}

const typeCases: ReadonlyArray<TypeCase> = [
  { name: "BOOLEAN", sqlType: "BOOLEAN", value: true, js: true, json: true },
  { name: "TINYINT", sqlType: "TINYINT", value: 1, js: 1, json: 1 },
  { name: "SMALLINT", sqlType: "SMALLINT", value: 2, js: 2, json: 2 },
  { name: "INTEGER", sqlType: "INTEGER", value: 3, js: 3, json: 3 },
  { name: "UTINYINT", sqlType: "UTINYINT", value: 6, js: 6, json: 6 },
  { name: "USMALLINT", sqlType: "USMALLINT", value: 7, js: 7, json: 7 },
  { name: "UINTEGER", sqlType: "UINTEGER", value: 8, js: 8, json: 8 },
  { name: "BIGINT", sqlType: "BIGINT", value: 4n, js: 4n, json: "4" },
  { name: "HUGEINT", sqlType: "HUGEINT", value: 5n, js: 5n, json: "5" },
  { name: "UBIGINT", sqlType: "UBIGINT", value: 9n, js: 9n, json: "9" },
  { name: "UHUGEINT", sqlType: "UHUGEINT", value: 10n, js: 10n, json: "10" },
  { name: "FLOAT", sqlType: "FLOAT", value: 1.5, js: 1.5, json: 1.5 },
  { name: "DOUBLE", sqlType: "DOUBLE", value: 2.5, js: 2.5, json: 2.5 },
  {
    name: "DECIMAL",
    sqlType: "DECIMAL(10, 2)",
    value: "12.34",
    js: 12.34,
    json: "12.34",
    rawClass: Duckdb.DuckDBDecimalValue
  },
  { name: "VARCHAR", sqlType: "VARCHAR", value: "duck", js: "duck", json: "duck" },
  {
    name: "ENUM",
    sqlType: "ENUM('duck', 'goose')",
    value: "duck",
    js: "duck",
    json: "duck"
  },
  {
    name: "BLOB",
    sqlType: "BLOB",
    value: new Uint8Array([1, 2]),
    js: new Uint8Array([1, 2]),
    json: "\\x01\\x02",
    rawClass: Duckdb.DuckDBBlobValue
  },
  {
    name: "BIT",
    sqlType: "BIT",
    value: "101",
    js: new Uint8Array([5, 253]),
    json: "101",
    rawClass: Duckdb.DuckDBBitValue
  },
  {
    name: "DATE",
    sqlType: "DATE",
    value: new Date("2024-01-02T00:00:00.000Z"),
    js: new Date("2024-01-02T00:00:00.000Z"),
    json: "2024-01-02",
    rawClass: Duckdb.DuckDBDateValue
  },
  {
    name: "TIME",
    sqlType: "TIME",
    value: "03:04:05",
    js: 11045000000n,
    json: "03:04:05",
    rawClass: Duckdb.DuckDBTimeValue
  },
  {
    name: "TIMESTAMP",
    sqlType: "TIMESTAMP",
    value: new Date("2024-01-02T03:04:05.000Z"),
    js: new Date("2024-01-02T03:04:05.000Z"),
    json: "2024-01-02 03:04:05",
    rawClass: Duckdb.DuckDBTimestampValue
  },
  {
    name: "TIMESTAMPTZ",
    sqlType: "TIMESTAMPTZ",
    value: new Date("2024-01-02T03:04:05.000Z"),
    js: new Date("2024-01-02T03:04:05.000Z"),
    json: "2024-01-02 03:04:05",
    rawClass: Duckdb.DuckDBTimestampTZValue,
    assertJson: (value) => {
      assert.isString(value)
      assert.match(value as string, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}[+-]\d{2}(?::\d{2})?$/)
    }
  },
  {
    name: "INTERVAL",
    sqlType: "INTERVAL",
    value: { months: 1, days: 2, micros: 3000000n },
    js: { months: 1, days: 2, micros: 3000000n },
    json: { months: 1, days: 2, micros: "3000000" },
    rawClass: Duckdb.DuckDBIntervalValue
  },
  {
    name: "UUID",
    sqlType: "UUID",
    value: "00000000-0000-0000-0000-000000000001",
    js: "00000000-0000-0000-0000-000000000001",
    json: "00000000-0000-0000-0000-000000000001",
    rawClass: Duckdb.DuckDBUUIDValue
  },
  {
    name: "LIST",
    sqlType: "INTEGER[]",
    value: [1, 2, 3],
    js: [1, 2, 3],
    json: [1, 2, 3],
    rawClass: Duckdb.DuckDBListValue
  },
  {
    name: "STRUCT",
    sqlType: "STRUCT(a INTEGER, b VARCHAR)",
    value: { a: 1, b: "x" },
    js: { a: 1, b: "x" },
    json: { a: 1, b: "x" },
    rawClass: Duckdb.DuckDBStructValue
  },
  {
    name: "MAP",
    sqlType: "MAP(INTEGER, VARCHAR)",
    value: new Map<number, string>([[1, "a"]]),
    js: [{ key: 1, value: "a" }],
    json: [{ key: 1, value: "a" }],
    rawClass: Duckdb.DuckDBMapValue
  },
  {
    name: "UNION",
    sqlType: "UNION(a INTEGER, b VARCHAR)",
    value: { tag: "a", value: 1 },
    js: { tag: "a", value: 1 },
    json: { tag: "a", value: 1 },
    rawClass: Duckdb.DuckDBUnionValue
  },
  {
    name: "VARIANT",
    sqlType: "VARIANT",
    value: "hello",
    js: "hello",
    json: "hello",
    rawClass: Duckdb.DuckDBVariantValue
  },
  {
    name: "JSON",
    sqlType: "JSON",
    value: "{\"k\":1}",
    js: "{\"k\":1}",
    json: "{\"k\":1}"
  }
]

const readRoundTrip = (
  typeCase: TypeCase,
  representation: Representation
) =>
  withClient(
    (client) =>
      Effect.gen(function*() {
        yield* client.unsafe(`create table t(v ${typeCase.sqlType})`)
        yield* client`insert into t values (${typeCase.value})`
        const rows = yield* client`select v from t`
        assert.strictEqual(rows.length, 1, `${typeCase.name}: expected one row`)
        return (rows[0] as Record<string, unknown>).v
      }),
    { resultRepresentation: representation }
  )

describe("TypeCodec integration", () => {
  for (const typeCase of typeCases) {
    it.effect(`${typeCase.name} round-trips in the js, json and raw representations`, () =>
      Effect.gen(function*() {
        for (const representation of representations) {
          const actual = yield* readRoundTrip(typeCase, representation)
          if (representation === "json") {
            if (typeCase.assertJson !== undefined) {
              typeCase.assertJson(actual)
            } else {
              assert.deepStrictEqual(canonical(actual), canonical(typeCase.json), `${typeCase.name}: json`)
            }
            continue
          }
          if (representation === "raw" && typeCase.rawClass !== undefined) {
            assert.instanceOf(actual, typeCase.rawClass as Constructor, `${typeCase.name}: raw`)
            continue
          }
          assert.deepStrictEqual(canonical(actual), canonical(typeCase.js), `${typeCase.name}: ${representation}`)
        }
      }))
  }

  it.effect("keeps repeated columns under a and a:1 in every representation", () =>
    Effect.gen(function*() {
      for (const representation of representations) {
        const rows = yield* withClient(
          (client) => client`select 1 as a, 2 as a, 3 as b`,
          { resultRepresentation: representation }
        )
        assert.deepStrictEqual(Object.keys(rows[0]), ["a", "a:1", "b"], representation)
        assert.deepStrictEqual(rows[0], { a: 1, "a:1": 2, b: 3 }, representation)
      }
    }))

  it.effect("reads an untyped NULL column as null in every representation", () =>
    Effect.gen(function*() {
      for (const representation of representations) {
        const result = yield* withClient(
          (client) =>
            Effect.gen(function*() {
              yield* client.unsafe("create table t as select null as x")
              const description = yield* client`select column_type from (describe t)`
              const rows = yield* client`select x from t`
              return { description, rows }
            }),
          { resultRepresentation: representation }
        )
        assert.deepStrictEqual(result.description, [{ column_type: "\"NULL\"" }], representation)
        assert.deepStrictEqual(result.rows, [{ x: null }], representation)
      }
    }))

  it.effect("uses the parameter type from a cast instead of rejecting a Date", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const rows = yield* client`select ${new Date("2024-01-02T03:04:05.000Z")}::date as d, ${new Date(
          "2024-01-02T03:04:05.000Z"
        )}::timestamp as ts`
        assert.deepStrictEqual(rows, [{
          d: new Date("2024-01-02T00:00:00.000Z"),
          ts: new Date("2024-01-02T03:04:05.000Z")
        }])
      })
    ))

  it.effect("still binds scalars when DuckDB cannot infer a parameter type", () =>
    withClient((client) =>
      Effect.gen(function*() {
        assert.deepStrictEqual(yield* client`select ${1} as n, ${"x"} as s`, [{ n: 1, s: "x" }])
      })
    ))

  it.effect("fails with an explicit message when a special value has no parameter type", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const cases: ReadonlyArray<readonly [string, unknown]> = [
          ["Date", new Date("2024-01-02T00:00:00.000Z")],
          ["array", [1, 2]],
          ["object", { a: 1 }],
          ["bytes", new Uint8Array([1])]
        ]
        for (const [name, value] of cases) {
          const error = yield* Effect.flip(client`select ${value} as x`)
          assert.strictEqual(error._tag, "SqlError", name)
          assert.include(sqlErrorCauseMessage(error), "explicit DuckDB type", name)
        }
      })
    ))

  it.effect("round-trips exact DECIMAL, HUGEINT, UUID, LIST, STRUCT, VARIANT and BLOB values in raw mode", () =>
    withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client.unsafe(
            `create table exact(
              d DECIMAL(38, 10),
              h HUGEINT,
              u UUID,
              l INTEGER[],
              s STRUCT(a INTEGER, b VARCHAR),
              v VARIANT,
              b BLOB
            )`
          )
          yield* client`insert into exact values (
            ${"1234567890123456789012345678.9012345678"},
            ${170141183460469231731687303715884105727n},
            ${"123e4567-e89b-12d3-a456-426614174000"},
            ${[1, 2]},
            ${{ a: 1, b: "x" }},
            ${"hello"},
            ${new Uint8Array([1, 2, 3])}
          )`
          const rows = yield* client`select * from exact`
          const raw = rows[0] as Record<string, unknown>
          assert.instanceOf(raw.d, Duckdb.DuckDBDecimalValue)
          assert.strictEqual(String(raw.d), "1234567890123456789012345678.9012345678")
          assert.strictEqual(String(raw.h), "170141183460469231731687303715884105727")
          assert.strictEqual(String(raw.u), "123e4567-e89b-12d3-a456-426614174000")
          assert.instanceOf(raw.l, Duckdb.DuckDBListValue)
          assert.instanceOf(raw.s, Duckdb.DuckDBStructValue)
          assert.instanceOf(raw.v, Duckdb.DuckDBVariantValue)
          assert.instanceOf(raw.b, Duckdb.DuckDBBlobValue)
          assert.deepStrictEqual(Array.from((raw.b as Duckdb.DuckDBBlobValue).bytes), [1, 2, 3])

          yield* client.unsafe(
            `create table exact_copy(
              d DECIMAL(38, 10),
              h HUGEINT,
              u UUID,
              l INTEGER[],
              s STRUCT(a INTEGER, b VARCHAR),
              v VARIANT,
              b BLOB
            )`
          )
          yield* client`insert into exact_copy values (${raw.d}, ${raw.h}, ${raw.u}, ${raw.l}, ${raw.s}, ${raw.v}, ${raw.b})`
          const copied = (yield* client`select * from exact_copy`)[0] as Record<string, unknown>
          for (const column of ["d", "h", "u", "l", "s", "v", "b"]) {
            assert.strictEqual(String(copied[column]), String(raw[column]), column)
          }
        }),
      { resultRepresentation: "raw" }
    ))

  it.effect("decodes through SqlSchema on js rows, including BIGINT and NULL", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const query = SqlSchema.findAll({
          Request: Schema.Struct({ id: Schema.Number }),
          Result: Schema.Struct({
            id: Schema.Number,
            count: Schema.BigInt,
            note: Schema.NullOr(Schema.String)
          }),
          execute: ({ id }) => client`select ${id}::integer as id, ${7}::bigint as count, null::varchar as note`
        })
        assert.deepStrictEqual(yield* query({ id: 1 }), [{ id: 1, count: 7n, note: null }])
      })
    ))

  it.effect("keeps the execution path identical across representations", () =>
    Effect.gen(function*() {
      const counts = yield* Effect.forEach(representations, (representation) =>
        withClient(
          (client) =>
            Effect.gen(function*() {
              yield* client.unsafe("create table t(v integer)")
              yield* client.unsafe("insert into t select * from range(5)")
              const rows = yield* client`select count(*) as c from t`
              return String((rows[0] as { c: unknown }).c)
            }),
          { resultRepresentation: representation }
        ))
      // The SQL and the row count are identical; only the representation of
      // COUNT(*) (a BIGINT) differs: bigint in js, a string in json, bigint in raw.
      assert.deepStrictEqual(counts, ["5", "5", "5"])
    }))

  it.effect("ignores SqlClient.SafeIntegers and always reads BIGINT as a bigint in js", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const rows = yield* client`select 100::bigint as value`.pipe(
          Effect.provideService(SqlClient.SafeIntegers, true)
        )
        assert.strictEqual((rows[0] as { readonly value: unknown }).value, 100n)
      })
    ))

  it.effect("deduplicates repeated column names with the driver's a / a:1 rule", () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        const reader = yield* Effect.promise(() => connection.runAndReadAll("select 1 as a, 2 as a, 3 as a, 4 as b"))
        try {
          assert.deepStrictEqual(reader.deduplicatedColumnNames(), ["a", "a:1", "a:2", "b"])
        } finally {
          reader.closeSync()
        }
      })
    ))
})
