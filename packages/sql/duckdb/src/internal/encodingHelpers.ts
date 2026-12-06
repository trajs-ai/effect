import * as Duckdb from "@duckdb/node-api"

/** @internal */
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

/** @internal */
export const isDuckDBWrapper = (value: unknown): boolean => wrapperClasses.some((Wrapper) => value instanceof Wrapper)

/** @internal */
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

/** @internal */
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

/** @internal */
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

/** @internal */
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

/** @internal */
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

/** @internal */
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** @internal */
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
