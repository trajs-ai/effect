/**
 * Scalar helpers for the DuckDB value encoder.
 *
 * **Details**
 *
 * Range checks and textual conversions that the type-directed encoder in
 * `encoding.ts` calls: integer bounds, `DECIMAL` scaling, `TIME` parsing, UUID
 * validation, `MAP` entry normalization and native wrapper detection. They
 * report invalid input through the encoder's `invalid` / `unsupported`
 * functions so every failure keeps the same `DuckdbCodecError` shape.
 *
 * @internal
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"

/**
 * A value is already one of the driver's specialized wrappers.
 *
 * @internal
 * @since 4.0.0
 */
export const wrapperClasses: ReadonlyArray<Function> = [
  Duckdb.DuckDBArrayValue,
  Duckdb.DuckDBBitValue,
  Duckdb.DuckDBBlobValue,
  Duckdb.DuckDBDateValue,
  Duckdb.DuckDBDecimalValue,
  Duckdb.DuckDBGeometryValue,
  Duckdb.DuckDBIntervalValue,
  Duckdb.DuckDBListValue,
  Duckdb.DuckDBMapValue,
  Duckdb.DuckDBStructValue,
  Duckdb.DuckDBTimestampMillisecondsValue,
  Duckdb.DuckDBTimestampNanosecondsValue,
  Duckdb.DuckDBTimestampSecondsValue,
  Duckdb.DuckDBTimestampTZValue,
  Duckdb.DuckDBTimestampTZNanosecondsValue,
  Duckdb.DuckDBTimestampValue,
  Duckdb.DuckDBTimeNSValue,
  Duckdb.DuckDBTimeTZValue,
  Duckdb.DuckDBTimeValue,
  Duckdb.DuckDBTupleValue,
  Duckdb.DuckDBUnionValue,
  Duckdb.DuckDBUUIDValue,
  Duckdb.DuckDBVariantValue
]

/**
 * Whether `value` was created by `@duckdb/node-api`.
 *
 * @internal
 * @since 4.0.0
 */
export const isDuckDBWrapper = (value: unknown): boolean => wrapperClasses.some((Wrapper) => value instanceof Wrapper)

/**
 * Names the JavaScript shape of `value` for an error message.
 *
 * @internal
 * @since 4.0.0
 */
export const describeValue = (value: unknown): string => {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (value instanceof Date) return "Date"
  if (value instanceof Uint8Array) return "Uint8Array"
  if (Array.isArray(value)) return "array"
  const constructor = (value as { constructor?: { name?: string } }).constructor?.name
  return constructor === undefined || constructor === "Object" ? "object" : constructor
}

// The 64-bit and 128-bit bounds do not survive a JS number, so they stay
// decimal strings; the narrower ones are exact as number literals.
const integerRanges: Readonly<Record<number, { readonly min: bigint; readonly max: bigint }>> = {
  [Duckdb.DuckDBTypeId.TINYINT]: { min: BigInt(-128), max: BigInt(127) },
  [Duckdb.DuckDBTypeId.SMALLINT]: { min: BigInt(-32_768), max: BigInt(32_767) },
  [Duckdb.DuckDBTypeId.INTEGER]: { min: BigInt(-2_147_483_648), max: BigInt(2_147_483_647) },
  [Duckdb.DuckDBTypeId.BIGINT]: {
    min: -BigInt("9223372036854775808"),
    max: BigInt("9223372036854775807")
  },
  [Duckdb.DuckDBTypeId.UTINYINT]: { min: BigInt(0), max: BigInt(255) },
  [Duckdb.DuckDBTypeId.USMALLINT]: { min: BigInt(0), max: BigInt(65_535) },
  [Duckdb.DuckDBTypeId.UINTEGER]: { min: BigInt(0), max: BigInt(4_294_967_295) },
  [Duckdb.DuckDBTypeId.UBIGINT]: { min: BigInt(0), max: BigInt("18446744073709551615") },
  [Duckdb.DuckDBTypeId.HUGEINT]: {
    min: -BigInt("170141183460469231731687303715884105728"),
    max: BigInt("170141183460469231731687303715884105727")
  },
  [Duckdb.DuckDBTypeId.UHUGEINT]: { min: BigInt(0), max: BigInt("340282366920938463463374607431768211455") }
}

/**
 * Coerces a bigint or integral number into a bigint, or fails with `invalid`.
 *
 * @internal
 * @since 4.0.0
 */
export const integerLike = (value: unknown, name: string, invalid: (message: string) => never): bigint => {
  if (typeof value === "bigint") return value
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      return invalid(`Expected an integer for ${name}, received ${value}`)
    }
    return BigInt(value)
  }
  return invalid(`Expected an integer for ${name}, received ${describeValue(value)}`)
}

/**
 * Encodes an integer value against the bounds of `type`.
 *
 * @internal
 * @since 4.0.0
 */
export const encodeInteger = (
  value: unknown,
  type: Duckdb.DuckDBType,
  invalid: (message: string) => never,
  unsupported: (message: string) => never
): Duckdb.DuckDBValue => {
  const name = type.toString()
  const range = integerRanges[type.typeId]
  if (range === undefined) return unsupported(`No integer range for ${name}`)
  const integer = integerLike(value, name, invalid)
  if (integer < range.min || integer > range.max) {
    return invalid(`${name} is out of range for ${integer}`)
  }
  // 32-bit and narrower values fit a JS number exactly; 64-bit and wider keep
  // the bigint so precision survives the bind.
  return type.typeId === Duckdb.DuckDBTypeId.BIGINT ||
      type.typeId === Duckdb.DuckDBTypeId.UBIGINT ||
      type.typeId === Duckdb.DuckDBTypeId.HUGEINT ||
      type.typeId === Duckdb.DuckDBTypeId.UHUGEINT
    ? integer
    : Number(integer)
}

/**
 * Converts a bigint, number or decimal string into a `DECIMAL` scaled bigint.
 *
 * @internal
 * @since 4.0.0
 */
export const decimalScaled = (
  value: unknown,
  width: number,
  scale: number,
  invalid: (message: string) => never
): bigint => {
  if (typeof value === "bigint") {
    const digits = value < BigInt(0) ? -value : value
    if (digits.toString().length > width) {
      return invalid(`DECIMAL(${width},${scale}): ${value} exceeds the precision`)
    }
    return value
  }
  let text: string
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return invalid(`DECIMAL(${width},${scale}): expected a finite number, received ${value}`)
    }
    text = value.toFixed(scale)
  } else if (typeof value === "string") {
    text = value.trim()
  } else {
    return invalid(`DECIMAL(${width},${scale}): expected a number, a scaled bigint or a decimal string`)
  }
  const match = /^([+-]?)(\d+)(?:\.(\d*))?$/.exec(text)
  if (match === null) {
    return invalid(`DECIMAL(${width},${scale}): ${JSON.stringify(text)} is not a decimal number`)
  }
  const fraction = match[3] ?? ""
  if (fraction.length > scale) {
    return invalid(`DECIMAL(${width},${scale}): ${JSON.stringify(text)} has more than ${scale} fraction digits`)
  }
  const digits = `${match[2]}${fraction.padEnd(scale, "0")}`.replace(/^0+(?=\d)/, "")
  if (digits.length > width) {
    return invalid(`DECIMAL(${width},${scale}): ${JSON.stringify(text)} exceeds the precision`)
  }
  const scaled = BigInt(digits)
  return match[1] === "-" ? -scaled : scaled
}

/**
 * Parses an `HH:MM:SS[.ffffff]` string, or passes a microsecond bigint through.
 *
 * @internal
 * @since 4.0.0
 */
export const timeMicros = (value: unknown, invalid: (message: string) => never): bigint => {
  if (typeof value === "bigint") return value
  if (typeof value !== "string") {
    return invalid(`TIME: expected a bigint of microseconds or an HH:MM:SS[.ffffff] string`)
  }
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/.exec(value.trim())
  if (match === null) {
    return invalid(`TIME: ${JSON.stringify(value)} is not an HH:MM:SS[.ffffff] string`)
  }
  const hours = Number(match[1])
  const minutes = Number(match[2])
  const seconds = match[3] === undefined ? 0 : Number(match[3])
  const fraction = match[4] === undefined ? "" : match[4]
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return invalid(`TIME: ${JSON.stringify(value)} is out of range`)
  }
  return BigInt(hours) * BigInt(3_600_000_000) +
    BigInt(minutes) * BigInt(60_000_000) +
    BigInt(seconds) * BigInt(1_000_000) +
    BigInt(fraction.padEnd(6, "0"))
}

/**
 * Whether `value` has the shape of a UUID string.
 *
 * @internal
 * @since 4.0.0
 */
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Normalizes a `MAP` value into `[key, value]` pairs.
 *
 * @internal
 * @since 4.0.0
 */
export const mapEntries = (
  value: unknown,
  invalid: (message: string) => never
): ReadonlyArray<readonly [unknown, unknown]> => {
  if (value instanceof Map) return Array.from(value.entries())
  if (!Array.isArray(value)) {
    return invalid(`MAP: expected a Map, an array of [key, value] pairs or a DuckDBMapValue`)
  }
  return value.map((entry) => {
    if (Array.isArray(entry) && entry.length === 2) return [entry[0], entry[1]] as const
    if (entry !== null && typeof entry === "object" && "key" in entry && "value" in entry) {
      return [(entry as { readonly key: unknown }).key, (entry as { readonly value: unknown }).value] as const
    }
    return invalid(`MAP: ${describeValue(entry)} is not a [key, value] pair`)
  })
}
