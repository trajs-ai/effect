/**
 * Type encoding and decoding: the `js`, `json` and `raw` result
 * representations, the parameter encoder and `SqlSchema` decoding.
 */
import * as Duckdb from "@duckdb/node-api"
import { DuckdbTypeCodec } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as SqlSchema from "effect/sql/SqlSchema"
import type { TestClient } from "./utils.ts"
import { assertRows, memoryClient, withClient } from "./utils.ts"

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

interface TypeCase {
  readonly name: string
  readonly sqlType: string
  readonly value: unknown
  readonly js: unknown
  readonly json: unknown
  readonly rawClass?: unknown
}

const typeCase = (
  [name, sqlType, value, js, json, rawClass]: readonly [string, string, unknown, unknown, unknown, unknown?]
): TypeCase => ({ name, sqlType, value, js, json, rawClass })

const date = new Date("2024-01-02T00:00:00.000Z")
const timestamp = new Date("2024-01-02T03:04:05.000Z")

const typeCases: ReadonlyArray<TypeCase> = [
  typeCase(["BOOLEAN", "BOOLEAN", true, true, true]),
  typeCase(["INTEGER", "INTEGER", 3, 3, 3]),
  typeCase(["BIGINT", "BIGINT", 4n, 4n, "4"]),
  typeCase(["DECIMAL", "DECIMAL(10, 2)", "12.34", 12.34, "12.34", Duckdb.DuckDBDecimalValue]),
  typeCase(["ENUM", "ENUM('duck', 'goose')", "duck", "duck", "duck"]),
  typeCase(["BLOB", "BLOB", new Uint8Array([1, 2]), new Uint8Array([1, 2]), "\\x01\\x02", Duckdb.DuckDBBlobValue]),
  typeCase(["BIT", "BIT", "101", new Uint8Array([5, 253]), "101", Duckdb.DuckDBBitValue]),
  typeCase(["DATE", "DATE", date, date, "2024-01-02", Duckdb.DuckDBDateValue]),
  typeCase(["TIMESTAMP", "TIMESTAMP", timestamp, timestamp, "2024-01-02 03:04:05", Duckdb.DuckDBTimestampValue]),
  typeCase([
    "INTERVAL",
    "INTERVAL",
    { months: 1, days: 2, micros: 3000000n },
    { months: 1, days: 2, micros: 3000000n },
    { months: 1, days: 2, micros: "3000000" },
    Duckdb.DuckDBIntervalValue
  ]),
  typeCase([
    "UUID",
    "UUID",
    "00000000-0000-0000-0000-000000000001",
    "00000000-0000-0000-0000-000000000001",
    "00000000-0000-0000-0000-000000000001",
    Duckdb.DuckDBUUIDValue
  ]),
  typeCase(["LIST", "INTEGER[]", [1, 2, 3], [1, 2, 3], [1, 2, 3], Duckdb.DuckDBListValue]),
  typeCase([
    "STRUCT",
    "STRUCT(a INTEGER, b VARCHAR)",
    { a: 1, b: "x" },
    { a: 1, b: "x" },
    { a: 1, b: "x" },
    Duckdb.DuckDBStructValue
  ]),
  typeCase(["MAP", "MAP(INTEGER, VARCHAR)", new Map<number, string>([[1, "a"]]), [{ key: 1, value: "a" }], [{
    key: 1,
    value: "a"
  }], Duckdb.DuckDBMapValue])
]

const readValue = Effect.fnUntraced(function*(client: TestClient, testCase: TypeCase) {
  yield* client.unsafe(`create or replace table t (v ${testCase.sqlType})`)
  yield* client.unsafe("insert into t values (?)", [testCase.value])
  const rows = yield* client.unsafe<{ readonly v: unknown }>("select v from t")
  assert.lengthOf(rows, 1, testCase.name)
  return rows[0].v
})

describe("result representations", () => {
  it.effect("js returns JavaScript built-ins for every type", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient()
      for (const testCase of typeCases) {
        assert.deepStrictEqual(canonical(yield* readValue(client, testCase)), canonical(testCase.js), testCase.name)
      }
    }))

  it.effect("json returns JSON-safe strings for lossy values", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient({ resultRepresentation: "json" })
      for (const testCase of typeCases) {
        assert.deepStrictEqual(canonical(yield* readValue(client, testCase)), canonical(testCase.json), testCase.name)
      }
    }))

  it.effect("raw returns the driver's specialized values", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient({ resultRepresentation: "raw" })
      for (const testCase of typeCases) {
        const value = yield* readValue(client, testCase)
        if (testCase.rawClass === undefined) {
          assert.deepStrictEqual(canonical(value), canonical(testCase.js), testCase.name)
        } else {
          assert.instanceOf(value, testCase.rawClass as new() => unknown, testCase.name)
        }
      }
    }))

  it.effect("deduplicates repeated column names as a, a:1 and reads NULL as null", () =>
    Effect.gen(function*() {
      for (const resultRepresentation of ["js", "json", "raw"] as const) {
        const rows = yield* withClient((client) => client`select 1 as a, 2 as a, null as b`, { resultRepresentation })
        assert.deepStrictEqual(rows, [{ a: 1, "a:1": 2, b: null }], resultRepresentation)
      }
    }))
})

describe("parameter encoding", () => {
  const { DuckdbCodecError, encodeValue } = DuckdbTypeCodec

  it.effect("encodes every JavaScript representation into its DuckDB value", () =>
    Effect.sync(() => {
      const cases: ReadonlyArray<readonly [unknown, Duckdb.DuckDBType | undefined, unknown]> = [
        [true, Duckdb.BOOLEAN, true],
        [1, Duckdb.INTEGER, 1],
        [4n, Duckdb.BIGINT, 4n],
        ["12345678901234.5678", Duckdb.DECIMAL(18, 4), Duckdb.decimalValue(123456789012345678n, 18, 4)],
        ["duck", Duckdb.ENUM(["duck", "goose"]), "duck"],
        [new Uint8Array([1, 2]), Duckdb.BLOB, Duckdb.blobValue(new Uint8Array([1, 2]))],
        ["101", Duckdb.BIT, Duckdb.bitValue("101")],
        [date, Duckdb.DATE, Duckdb.dateValue(19724)],
        ["03:04:05", Duckdb.TIME, Duckdb.timeValue(11045000000n)],
        [{ months: 1, days: 2, micros: 3000000n }, Duckdb.INTERVAL, Duckdb.intervalValue(1, 2, 3000000n)],
        [[1, 2, 3], Duckdb.LIST(Duckdb.INTEGER), Duckdb.listValue([1, 2, 3])],
        [
          { a: 1, b: "x" },
          Duckdb.STRUCT({ a: Duckdb.INTEGER, b: Duckdb.VARCHAR }),
          Duckdb.structValue({ a: 1, b: "x" })
        ],
        [new Map([[1, "a"]]), Duckdb.MAP(Duckdb.INTEGER, Duckdb.VARCHAR), Duckdb.mapValue([{ key: 1, value: "a" }])],
        [{ tag: "a", value: 1 }, Duckdb.UNION({ a: Duckdb.INTEGER }), Duckdb.unionValue("a", 1)],
        ["hello", Duckdb.VARIANT, Duckdb.variantValue("hello")],
        [null, Duckdb.SQLNULL, null]
      ]
      for (const [value, type, expected] of cases) {
        assert.deepStrictEqual(encodeValue(value, type), expected, String(type))
      }
    }))

  it.effect("rejects values that do not fit the target type or have none", () =>
    Effect.sync(() => {
      const cases: ReadonlyArray<readonly [unknown, Duckdb.DuckDBType | undefined, string]> = [
        [128, Duckdb.TINYINT, "InvalidValue"],
        [1.5, Duckdb.INTEGER, "InvalidValue"],
        ["abc", Duckdb.DECIMAL(10, 2), "InvalidValue"],
        ["swan", Duckdb.ENUM(["duck", "goose"]), "InvalidValue"],
        ["2024-01-02", Duckdb.DATE, "InvalidValue"],
        [new Date(), undefined, "MissingType"],
        [[1], undefined, "MissingType"],
        [new Uint8Array([1]), undefined, "MissingType"]
      ]
      for (const [value, type, reason] of cases) {
        try {
          encodeValue(value, type)
          assert.fail(`expected ${String(value)} as ${String(type)} to be rejected`)
        } catch (error) {
          assert.instanceOf(error, DuckdbCodecError, `${String(value)} as ${String(type)}`)
          assert.strictEqual((error as DuckdbTypeCodec.DuckdbCodecError).reason, reason)
        }
      }
    }))
})

describe("decoding", () => {
  it.effect("decodes js rows through SqlSchema, including BIGINT and NULL", () =>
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
        assertRows(yield* query({ id: 1 }), [{ id: 1, count: 7n, note: null }])
      })
    ))
})
