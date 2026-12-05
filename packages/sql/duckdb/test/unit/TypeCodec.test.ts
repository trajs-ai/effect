/**
 * Pure, database-free tests for the DuckDB type codecs: the encoding table,
 * the decoding table and the duplicate-column-name rule.
 *
 * The integration counterpart in `test/integration/TypeCodec.test.ts` proves
 * the same table against a real in-memory DuckDB in all three result
 * representations.
 *
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import { DuckdbTypeCodec } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"

const { DuckdbCodecError, decodeValue, deduplicatedColumnNames, encodeValue, inferValueType } = DuckdbTypeCodec

const assertCodecError = (
  evaluate: () => unknown,
  reason: "InvalidValue" | "MissingType" | "UnsupportedType"
): void => {
  try {
    evaluate()
  } catch (error) {
    assert.isTrue(error instanceof DuckdbCodecError, `expected a DuckdbCodecError, received ${String(error)}`)
    assert.strictEqual(
      (error as DuckdbTypeCodec.DuckdbCodecError).reason,
      reason,
      (error as DuckdbTypeCodec.DuckdbCodecError).message
    )
    return
  }
  assert.fail("expected a DuckdbCodecError")
}

interface EncodeCase {
  readonly name: string
  readonly value: unknown
  readonly type: Duckdb.DuckDBType | undefined
  readonly expected: Duckdb.DuckDBValue
}

const encodeCases: ReadonlyArray<EncodeCase> = [
  { name: "boolean", value: true, type: Duckdb.BOOLEAN, expected: true },
  { name: "tinyint", value: 127, type: Duckdb.TINYINT, expected: 127 },
  { name: "tinyint lower bound", value: -128, type: Duckdb.TINYINT, expected: -128 },
  { name: "smallint", value: 32767, type: Duckdb.SMALLINT, expected: 32767 },
  { name: "integer", value: 2147483647, type: Duckdb.INTEGER, expected: 2147483647 },
  { name: "bigint", value: 4n, type: Duckdb.BIGINT, expected: 4n },
  { name: "bigint maximum", value: 9223372036854775807n, type: Duckdb.BIGINT, expected: 9223372036854775807n },
  { name: "utinyint", value: 255, type: Duckdb.UTINYINT, expected: 255 },
  { name: "usmallint", value: 65535, type: Duckdb.USMALLINT, expected: 65535 },
  { name: "uinteger", value: 4294967295, type: Duckdb.UINTEGER, expected: 4294967295 },
  { name: "ubigint", value: 18446744073709551615n, type: Duckdb.UBIGINT, expected: 18446744073709551615n },
  {
    name: "hugeint maximum",
    value: 170141183460469231731687303715884105727n,
    type: Duckdb.HUGEINT,
    expected: 170141183460469231731687303715884105727n
  },
  {
    name: "uhugeint maximum",
    value: 340282366920938463463374607431768211455n,
    type: Duckdb.UHUGEINT,
    expected: 340282366920938463463374607431768211455n
  },
  { name: "float", value: 1.5, type: Duckdb.FLOAT, expected: 1.5 },
  { name: "double", value: 2.5, type: Duckdb.DOUBLE, expected: 2.5 },
  {
    name: "decimal from string",
    value: "12345678901234.5678",
    type: Duckdb.DECIMAL(18, 4),
    expected: Duckdb.decimalValue(123456789012345678n, 18, 4)
  },
  {
    name: "decimal from number",
    value: 12.34,
    type: Duckdb.DECIMAL(10, 2),
    expected: Duckdb.decimalValue(1234n, 10, 2)
  },
  {
    name: "decimal from scaled bigint",
    value: 1234n,
    type: Duckdb.DECIMAL(10, 2),
    expected: Duckdb.decimalValue(1234n, 10, 2)
  },
  { name: "varchar", value: "duck", type: Duckdb.VARCHAR, expected: "duck" },
  { name: "varchar from number", value: 42, type: Duckdb.VARCHAR, expected: "42" },
  { name: "enum", value: "duck", type: Duckdb.ENUM(["duck", "goose"]), expected: "duck" },
  {
    name: "blob",
    value: new Uint8Array([1, 2]),
    type: Duckdb.BLOB,
    expected: Duckdb.blobValue(new Uint8Array([1, 2]))
  },
  { name: "bit from string", value: "101", type: Duckdb.BIT, expected: Duckdb.bitValue("101") },
  {
    name: "bit from booleans",
    value: [true, false, true],
    type: Duckdb.BIT,
    expected: Duckdb.bitValue([true, false, true])
  },
  {
    name: "date from Date",
    value: new Date("2024-01-02T00:00:00.000Z"),
    type: Duckdb.DATE,
    expected: Duckdb.dateValue(19724)
  },
  {
    name: "timestamp from Date",
    value: new Date("2024-01-02T03:04:05.000Z"),
    type: Duckdb.TIMESTAMP,
    expected: Duckdb.timestampValue(1704164645000000n)
  },
  {
    name: "timestamptz from Date",
    value: new Date("2024-01-02T03:04:05.000Z"),
    type: Duckdb.TIMESTAMPTZ,
    expected: Duckdb.timestampTZValue(1704164645000000n)
  },
  { name: "time from string", value: "03:04:05", type: Duckdb.TIME, expected: Duckdb.timeValue(11045000000n) },
  { name: "time from bigint", value: 11045000000n, type: Duckdb.TIME, expected: Duckdb.timeValue(11045000000n) },
  {
    name: "time with microseconds",
    value: "03:04:05.000123",
    type: Duckdb.TIME,
    expected: Duckdb.timeValue(11045000123n)
  },
  {
    name: "interval from object",
    value: { months: 1, days: 2, micros: 3000000n },
    type: Duckdb.INTERVAL,
    expected: Duckdb.intervalValue(1, 2, 3000000n)
  },
  {
    name: "uuid from string",
    value: "00000000-0000-0000-0000-000000000001",
    type: Duckdb.UUID,
    expected: Duckdb.jsToDuckDBValue("00000000-0000-0000-0000-000000000001", Duckdb.UUID)
  },
  {
    name: "list with element type",
    value: [1, 2, 3],
    type: Duckdb.LIST(Duckdb.INTEGER),
    expected: Duckdb.listValue([1, 2, 3])
  },
  {
    name: "nested list",
    value: [[1, 2], [3]],
    type: Duckdb.LIST(Duckdb.LIST(Duckdb.INTEGER)),
    expected: Duckdb.listValue([Duckdb.listValue([1, 2]), Duckdb.listValue([3])])
  },
  {
    name: "struct with entry types",
    value: { a: 1, b: "x" },
    type: Duckdb.STRUCT({ a: Duckdb.INTEGER, b: Duckdb.VARCHAR }),
    expected: Duckdb.structValue({ a: 1, b: "x" })
  },
  {
    name: "map from Map",
    value: new Map<number, string>([[1, "a"]]),
    type: Duckdb.MAP(Duckdb.INTEGER, Duckdb.VARCHAR),
    expected: Duckdb.mapValue([{ key: 1, value: "a" }])
  },
  {
    name: "map from pairs",
    value: [[1, "a"]],
    type: Duckdb.MAP(Duckdb.INTEGER, Duckdb.VARCHAR),
    expected: Duckdb.mapValue([{ key: 1, value: "a" }])
  },
  {
    name: "map from entries",
    value: [{ key: 1, value: "a" }],
    type: Duckdb.MAP(Duckdb.INTEGER, Duckdb.VARCHAR),
    expected: Duckdb.mapValue([{ key: 1, value: "a" }])
  },
  {
    name: "union",
    value: { tag: "a", value: 1 },
    type: Duckdb.UNION({ a: Duckdb.INTEGER, b: Duckdb.VARCHAR }),
    expected: Duckdb.unionValue("a", 1)
  },
  {
    name: "variant from scalar",
    value: "hello",
    type: Duckdb.VARIANT,
    expected: Duckdb.variantValue("hello")
  },
  { name: "null for a typed parameter", value: null, type: Duckdb.INTEGER, expected: null },
  { name: "undefined is null", value: undefined, type: Duckdb.VARCHAR, expected: null },
  { name: "null for an untyped NULL", value: null, type: Duckdb.SQLNULL, expected: null },
  { name: "typed values pass through", value: 4n, type: undefined, expected: 4n },
  { name: "strings pass through", value: "x", type: undefined, expected: "x" }
]

interface InvalidEncodeCase {
  readonly name: string
  readonly value: unknown
  readonly type: Duckdb.DuckDBType | undefined
  readonly reason: "InvalidValue" | "MissingType" | "UnsupportedType"
}

const invalidEncodeCases: ReadonlyArray<InvalidEncodeCase> = [
  { name: "tinyint overflow", value: 128, type: Duckdb.TINYINT, reason: "InvalidValue" },
  { name: "tinyint underflow", value: -129, type: Duckdb.TINYINT, reason: "InvalidValue" },
  { name: "smallint overflow", value: 32768, type: Duckdb.SMALLINT, reason: "InvalidValue" },
  { name: "integer overflow", value: 2147483648, type: Duckdb.INTEGER, reason: "InvalidValue" },
  { name: "bigint overflow", value: 9223372036854775808n, type: Duckdb.BIGINT, reason: "InvalidValue" },
  { name: "unsigned negative", value: -1, type: Duckdb.UINTEGER, reason: "InvalidValue" },
  { name: "ubigint overflow", value: 18446744073709551616n, type: Duckdb.UBIGINT, reason: "InvalidValue" },
  {
    name: "hugeint overflow",
    value: 170141183460469231731687303715884105728n,
    type: Duckdb.HUGEINT,
    reason: "InvalidValue"
  },
  { name: "uhugeint negative", value: -1n, type: Duckdb.UHUGEINT, reason: "InvalidValue" },
  { name: "integer is not an integer", value: 1.5, type: Duckdb.INTEGER, reason: "InvalidValue" },
  { name: "decimal has too many fraction digits", value: "1.234", type: Duckdb.DECIMAL(5, 2), reason: "InvalidValue" },
  { name: "decimal has too many digits", value: "123456789.9", type: Duckdb.DECIMAL(10, 2), reason: "InvalidValue" },
  { name: "decimal is not numeric", value: "twelve", type: Duckdb.DECIMAL(10, 2), reason: "InvalidValue" },
  { name: "enum value is not a member", value: "swan", type: Duckdb.ENUM(["duck", "goose"]), reason: "InvalidValue" },
  { name: "blob is a string", value: "abc", type: Duckdb.BLOB, reason: "InvalidValue" },
  { name: "bit has invalid characters", value: "102", type: Duckdb.BIT, reason: "InvalidValue" },
  { name: "date is a string", value: "2024-01-02", type: Duckdb.DATE, reason: "InvalidValue" },
  { name: "time string is malformed", value: "3:4", type: Duckdb.TIME, reason: "InvalidValue" },
  { name: "uuid is malformed", value: "not-a-uuid", type: Duckdb.UUID, reason: "InvalidValue" },
  { name: "list element type mismatch", value: [1, "x"], type: Duckdb.LIST(Duckdb.INTEGER), reason: "InvalidValue" },
  {
    name: "struct is missing an entry",
    value: { a: 1 },
    type: Duckdb.STRUCT({ a: Duckdb.INTEGER, b: Duckdb.INTEGER }),
    reason: "InvalidValue"
  },
  {
    name: "union tag is unknown",
    value: { tag: "z", value: 1 },
    type: Duckdb.UNION({ a: Duckdb.INTEGER }),
    reason: "InvalidValue"
  },
  { name: "variant is an object", value: { a: 1 }, type: Duckdb.VARIANT, reason: "InvalidValue" },
  { name: "array without a type", value: [1, 2], type: undefined, reason: "MissingType" },
  { name: "object without a type", value: { a: 1 }, type: undefined, reason: "MissingType" },
  { name: "bytes without a type", value: new Uint8Array([1]), type: undefined, reason: "MissingType" },
  { name: "Date without a type", value: new Date("2024-01-02T00:00:00.000Z"), type: undefined, reason: "MissingType" }
]

describe("DuckdbTypeCodec", () => {
  it.effect("deduplicates repeated column names with the a / a:1 rule", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(deduplicatedColumnNames([]), [])
      assert.deepStrictEqual(deduplicatedColumnNames(["a", "b"]), ["a", "b"])
      assert.deepStrictEqual(deduplicatedColumnNames(["a", "a", "a", "b"]), ["a", "a:1", "a:2", "b"])
    }))

  it.effect("infers basic scalar types and declines the rest", () =>
    Effect.sync(() => {
      assert.strictEqual(String(inferValueType(true)), "BOOLEAN")
      assert.strictEqual(String(inferValueType(1)), "INTEGER")
      assert.strictEqual(String(inferValueType(1.5)), "DOUBLE")
      assert.strictEqual(String(inferValueType(4n)), "HUGEINT")
      assert.strictEqual(String(inferValueType("x")), "VARCHAR")
      assert.isUndefined(inferValueType(null))
      assert.isUndefined(inferValueType(new Date()))
      assert.isUndefined(inferValueType([]))
    }))

  it.effect("encodes the JavaScript representation for each DuckDB type", () =>
    Effect.sync(() => {
      for (const testCase of encodeCases) {
        assert.deepStrictEqual(encodeValue(testCase.value, testCase.type), testCase.expected, testCase.name)
      }
    }))

  it.effect("rejects values that do not fit the target type", () =>
    Effect.sync(() => {
      for (const testCase of invalidEncodeCases) {
        assertCodecError(() => encodeValue(testCase.value, testCase.type), testCase.reason)
      }
    }))

  it.effect("decodes raw DuckDB values into the JavaScript representation", () =>
    Effect.sync(() => {
      assert.isNull(decodeValue(null, Duckdb.INTEGER))
      assert.strictEqual(decodeValue(true, Duckdb.BOOLEAN), true)
      assert.strictEqual(decodeValue(4n, Duckdb.BIGINT), 4n)
      assert.strictEqual(decodeValue(5n, Duckdb.HUGEINT), 5n)
      assert.strictEqual(decodeValue(1.5, Duckdb.DOUBLE), 1.5)
      assert.strictEqual(decodeValue(Duckdb.decimalValue(1234n, 10, 2), Duckdb.DECIMAL(10, 2)), 12.34)
      assert.strictEqual(decodeValue("duck", Duckdb.ENUM(["duck"])), "duck")
      assert.deepStrictEqual(
        decodeValue(Duckdb.blobValue(new Uint8Array([1, 2])), Duckdb.BLOB),
        new Uint8Array([1, 2])
      )
      assert.deepStrictEqual(decodeValue(Duckdb.bitValue("101"), Duckdb.BIT), new Uint8Array([5, 253]))
      assert.deepStrictEqual(decodeValue(Duckdb.dateValue(19724), Duckdb.DATE), new Date("2024-01-02T00:00:00.000Z"))
      assert.strictEqual(decodeValue(Duckdb.timeValue(11045000000n), Duckdb.TIME), 11045000000n)
      assert.deepStrictEqual(
        decodeValue(Duckdb.timestampValue(1704164645000000n), Duckdb.TIMESTAMP),
        new Date("2024-01-02T03:04:05.000Z")
      )
      assert.deepStrictEqual(
        decodeValue(Duckdb.timestampTZValue(1704164645000000n), Duckdb.TIMESTAMPTZ),
        new Date("2024-01-02T03:04:05.000Z")
      )
      assert.deepStrictEqual(
        decodeValue(Duckdb.intervalValue(1, 2, 3000000n), Duckdb.INTERVAL),
        { months: 1, days: 2, micros: 3000000n }
      )
      assert.strictEqual(
        decodeValue(Duckdb.uuidValue(1n), Duckdb.UUID),
        "00000000-0000-0000-0000-000000000001"
      )
      assert.deepStrictEqual(
        decodeValue(Duckdb.listValue([1, 2]), Duckdb.LIST(Duckdb.INTEGER)),
        [1, 2]
      )
      assert.deepStrictEqual(
        decodeValue(Duckdb.structValue({ a: 1, b: "x" }), Duckdb.STRUCT({ a: Duckdb.INTEGER, b: Duckdb.VARCHAR })),
        { a: 1, b: "x" }
      )
      assert.deepStrictEqual(
        decodeValue(
          Duckdb.mapValue([{ key: 1, value: "a" }]),
          Duckdb.MAP(Duckdb.INTEGER, Duckdb.VARCHAR)
        ),
        [{ key: 1, value: "a" }]
      )
      assert.deepStrictEqual(
        decodeValue(Duckdb.unionValue("a", 1), Duckdb.UNION({ a: Duckdb.INTEGER })),
        { tag: "a", value: 1 }
      )
      assert.strictEqual(decodeValue(Duckdb.variantValue("hello"), Duckdb.VARIANT), "hello")
      assert.isNull(decodeValue(null, Duckdb.SQLNULL))
      assert.strictEqual(decodeValue("{\"k\":1}", Duckdb.VARCHAR), "{\"k\":1}")
    }))

  it.effect("round-trips the JavaScript representation through the codec", () =>
    Effect.sync(() => {
      const cases: ReadonlyArray<readonly [unknown, Duckdb.DuckDBType]> = [
        [true, Duckdb.BOOLEAN],
        [4n, Duckdb.BIGINT],
        [170141183460469231731687303715884105727n, Duckdb.HUGEINT],
        [12.34, Duckdb.DECIMAL(10, 2)],
        ["duck", Duckdb.VARCHAR],
        ["00000000-0000-0000-0000-000000000001", Duckdb.UUID],
        [[1, 2, 3], Duckdb.LIST(Duckdb.INTEGER)],
        [{ a: 1, b: "x" }, Duckdb.STRUCT({ a: Duckdb.INTEGER, b: Duckdb.VARCHAR })],
        [{ tag: "a", value: 1 }, Duckdb.UNION({ a: Duckdb.INTEGER })],
        ["hello", Duckdb.VARIANT]
      ]
      for (const [value, type] of cases) {
        assert.deepStrictEqual(decodeValue(encodeValue(value, type), type), value, String(type))
      }
    }))
})
