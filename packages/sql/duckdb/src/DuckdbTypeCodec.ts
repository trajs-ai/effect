/**
 * Bidirectional conversion between DuckDB types and JavaScript values.
 *
 * **Details**
 *
 * The `@duckdb/node-api` driver already converts values, but its behavior is
 * split across three readers (`getRowObjectsJS`, `getRowObjectsJson`,
 * `getRowObjects`) and its bind path accepts values it cannot safely encode
 * (a string as `TIME`, a `Map` as `MAP`, a plain object as `VARIANT`). This
 * module fixes one explicit encoding contract on top of it:
 *
 * - {@link encodeValue} accepts the JavaScript shape documented in `TYPES.md`
 *   and validates it against the target `DuckDBType`, producing a
 *   `DuckDBValue` that the driver can bind.
 * - {@link decodeValue} converts a raw `DuckDBValue` to the same JavaScript
 *   shape `getRowObjectsJS` produces.
 * - {@link deduplicatedColumnNames} mirrors DuckDB's `a` / `a:1` rule.
 *
 * Encoding prefers the parameter type the driver infers for a prepared
 * statement. Only values that the driver can infer on its own (booleans,
 * numbers, bigints, strings) are passed through when no type is available;
 * `Date`, arrays, plain objects and `Uint8Array` fail with
 * {@link DuckdbCodecError} instead of reaching the driver's
 * `Cannot create values of type ANY` error.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import * as Data from "effect/Data"

/**
 * How a query result is materialized into row objects.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbResultRepresentation = "js" | "json" | "raw"

/**
 * Failure raised while encoding a parameter or decoding a result value.
 *
 * @stability unstable
 * @category errors
 * @since 4.0.0
 */
export class DuckdbCodecError extends Data.TaggedError("DuckdbCodecError")<{
  readonly message: string
  readonly reason: "InvalidValue" | "MissingType" | "UnsupportedType"
}> {}

const invalid = (message: string): never => {
  throw new DuckdbCodecError({ message: `DuckdbTypeCodec: ${message}`, reason: "InvalidValue" })
}

const unsupported = (message: string): never => {
  throw new DuckdbCodecError({ message: `DuckdbTypeCodec: ${message}`, reason: "UnsupportedType" })
}

const typeName = (type: Duckdb.DuckDBType): string => type.toString()

const describeValue = (value: unknown): string => {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (value instanceof Date) return "Date"
  if (value instanceof Uint8Array) return "Uint8Array"
  if (Array.isArray(value)) return "array"
  const constructor = (value as { constructor?: { name?: string } }).constructor?.name
  return constructor === undefined || constructor === "Object" ? "object" : constructor
}

const wrapperClasses: ReadonlyArray<Function> = [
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

const isDuckDBWrapper = (value: unknown): boolean => wrapperClasses.some((Wrapper) => value instanceof Wrapper)

const integerRanges: Readonly<Record<number, { readonly min: bigint; readonly max: bigint }>> = {
  [Duckdb.DuckDBTypeId.TINYINT]: { min: -BigInt("128"), max: BigInt("127") },
  [Duckdb.DuckDBTypeId.SMALLINT]: { min: -BigInt("32768"), max: BigInt("32767") },
  [Duckdb.DuckDBTypeId.INTEGER]: { min: -BigInt("2147483648"), max: BigInt("2147483647") },
  [Duckdb.DuckDBTypeId.BIGINT]: { min: -BigInt("9223372036854775808"), max: BigInt("9223372036854775807") },
  [Duckdb.DuckDBTypeId.UTINYINT]: { min: BigInt("0"), max: BigInt("255") },
  [Duckdb.DuckDBTypeId.USMALLINT]: { min: BigInt("0"), max: BigInt("65535") },
  [Duckdb.DuckDBTypeId.UINTEGER]: { min: BigInt("0"), max: BigInt("4294967295") },
  [Duckdb.DuckDBTypeId.UBIGINT]: { min: BigInt("0"), max: BigInt("18446744073709551615") },
  [Duckdb.DuckDBTypeId.HUGEINT]: {
    min: -BigInt("170141183460469231731687303715884105728"),
    max: BigInt("170141183460469231731687303715884105727")
  },
  [Duckdb.DuckDBTypeId.UHUGEINT]: { min: BigInt("0"), max: BigInt("340282366920938463463374607431768211455") }
}

const integerLike = (value: unknown, name: string): bigint => {
  if (typeof value === "bigint") return value
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      return invalid(`Expected an integer for ${name}, received ${value}`)
    }
    return BigInt(value)
  }
  return invalid(`Expected an integer for ${name}, received ${describeValue(value)}`)
}

const encodeInteger = (value: unknown, type: Duckdb.DuckDBType): Duckdb.DuckDBValue => {
  const name = typeName(type)
  const range = integerRanges[type.typeId]
  if (range === undefined) return unsupported(`No integer range for ${name}`)
  const integer = integerLike(value, name)
  if (integer < range.min || integer > range.max) {
    return invalid(`${name} is out of range for ${String(integer)}`)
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

const decimalScaled = (value: unknown, width: number, scale: number): bigint => {
  if (typeof value === "bigint") {
    const digits = value < BigInt("0") ? -value : value
    if (digits.toString().length > width) {
      return invalid(`DECIMAL(${width},${scale}): ${String(value)} exceeds the precision`)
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

const timeMicros = (value: unknown): bigint => {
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
  return BigInt(hours) * BigInt("3600000000") +
    BigInt(minutes) * BigInt("60000000") +
    BigInt(seconds) * BigInt("1000000") +
    BigInt(fraction.padEnd(6, "0"))
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const mapEntries = (value: unknown): ReadonlyArray<readonly [unknown, unknown]> => {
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

const encodeTyped = (value: unknown, type: Duckdb.DuckDBType): Duckdb.DuckDBValue => {
  const name = typeName(type)
  if (type instanceof Duckdb.DuckDBDecimalType) {
    return Duckdb.decimalValue(decimalScaled(value, type.width, type.scale), type.width, type.scale)
  }
  if (type instanceof Duckdb.DuckDBListType || type instanceof Duckdb.DuckDBArrayType) {
    if (!Array.isArray(value)) {
      return invalid(`${name}: expected an array, received ${describeValue(value)}`)
    }
    const items = value.map((item) => encodeValue(item, type.valueType))
    return type instanceof Duckdb.DuckDBArrayType
      ? Duckdb.arrayValue(items)
      : Duckdb.listValue(items)
  }
  if (type instanceof Duckdb.DuckDBStructType) {
    if (type.isTuple) {
      if (!Array.isArray(value)) {
        return invalid(`${name}: expected an array for a tuple, received ${describeValue(value)}`)
      }
      if (value.length !== type.entryTypes.length) {
        return invalid(`${name}: expected ${type.entryTypes.length} tuple entries, received ${value.length}`)
      }
      return Duckdb.tupleValue(value.map((item, index) => encodeValue(item, type.entryTypes[index])))
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return invalid(`${name}: expected a plain object, received ${describeValue(value)}`)
    }
    const entries: Record<string, Duckdb.DuckDBValue> = {}
    for (const entryName of type.entryNames) {
      if (!(entryName in value)) {
        return invalid(`${name}: missing entry ${JSON.stringify(entryName)}`)
      }
      entries[entryName] = encodeValue((value as Record<string, unknown>)[entryName], type.typeForEntry(entryName))
    }
    return Duckdb.structValue(entries)
  }
  if (type instanceof Duckdb.DuckDBMapType) {
    const entries = mapEntries(value).map(([key, entryValue]) => ({
      key: encodeValue(key, type.keyType),
      value: encodeValue(entryValue, type.valueType)
    }))
    return Duckdb.mapValue(entries)
  }
  if (type instanceof Duckdb.DuckDBUnionType) {
    const union = unwrapUnion(value, type)
    return Duckdb.unionValue(union.tag, encodeValue(union.value, type.memberTypeForTag(union.tag)))
  }
  if (type instanceof Duckdb.DuckDBEnumType) {
    if (typeof value !== "string" || !type.values.includes(value)) {
      return invalid(`${name}: expected one of ${type.values.join(", ")}, received ${String(value)}`)
    }
    return value
  }

  switch (type.typeId) {
    case Duckdb.DuckDBTypeId.BOOLEAN: {
      if (typeof value !== "boolean") {
        return invalid(`${name}: expected a boolean, received ${describeValue(value)}`)
      }
      return value
    }
    case Duckdb.DuckDBTypeId.TINYINT:
    case Duckdb.DuckDBTypeId.SMALLINT:
    case Duckdb.DuckDBTypeId.INTEGER:
    case Duckdb.DuckDBTypeId.BIGINT:
    case Duckdb.DuckDBTypeId.UTINYINT:
    case Duckdb.DuckDBTypeId.USMALLINT:
    case Duckdb.DuckDBTypeId.UINTEGER:
    case Duckdb.DuckDBTypeId.UBIGINT:
    case Duckdb.DuckDBTypeId.HUGEINT:
    case Duckdb.DuckDBTypeId.UHUGEINT:
      return encodeInteger(value, type)
    case Duckdb.DuckDBTypeId.FLOAT:
    case Duckdb.DuckDBTypeId.DOUBLE: {
      if (typeof value !== "number") {
        return invalid(`${name}: expected a number, received ${describeValue(value)}`)
      }
      return value
    }
    case Duckdb.DuckDBTypeId.VARCHAR: {
      if (typeof value === "string") return value
      if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
        return String(value)
      }
      return invalid(`${name}: expected a string, received ${describeValue(value)}`)
    }
    case Duckdb.DuckDBTypeId.BLOB: {
      if (!(value instanceof Uint8Array)) {
        return invalid(`${name}: expected a Uint8Array, received ${describeValue(value)}`)
      }
      return Duckdb.blobValue(value)
    }
    case Duckdb.DuckDBTypeId.BIT: {
      if (typeof value === "string") {
        if (!/^[01]*$/.test(value)) {
          return invalid(`${name}: expected a string of 0 and 1, received ${JSON.stringify(value)}`)
        }
        return Duckdb.bitValue(value)
      }
      if (Array.isArray(value) && value.every((bit) => typeof bit === "boolean" || bit === 0 || bit === 1)) {
        return Duckdb.bitValue(value as ReadonlyArray<boolean>)
      }
      return invalid(`${name}: expected a bit string or an array of booleans`)
    }
    case Duckdb.DuckDBTypeId.DATE:
    case Duckdb.DuckDBTypeId.TIMESTAMP:
    case Duckdb.DuckDBTypeId.TIMESTAMP_S:
    case Duckdb.DuckDBTypeId.TIMESTAMP_MS:
    case Duckdb.DuckDBTypeId.TIMESTAMP_NS:
    case Duckdb.DuckDBTypeId.TIMESTAMP_TZ:
    case Duckdb.DuckDBTypeId.TIMESTAMP_TZ_NS: {
      if (!(value instanceof Date)) {
        return invalid(`${name}: expected a Date, received ${describeValue(value)}`)
      }
      if (Number.isNaN(value.getTime())) {
        return invalid(`${name}: received an invalid Date`)
      }
      return Duckdb.jsToDuckDBValue(value as never, type as never)
    }
    case Duckdb.DuckDBTypeId.TIME:
      return Duckdb.timeValue(timeMicros(value))
    case Duckdb.DuckDBTypeId.TIME_NS:
      return Duckdb.timeNSValue(timeMicros(value) * BigInt("1000"))
    case Duckdb.DuckDBTypeId.INTERVAL: {
      if (value === null || typeof value !== "object") {
        return invalid(`${name}: expected an object with months, days and micros`)
      }
      const interval = value as { readonly months?: unknown; readonly days?: unknown; readonly micros?: unknown }
      const months = integerLike(interval.months ?? 0, `${name} months`)
      const days = integerLike(interval.days ?? 0, `${name} days`)
      const micros = integerLike(interval.micros ?? BigInt("0"), `${name} micros`)
      return Duckdb.intervalValue(Number(months), Number(days), micros)
    }
    case Duckdb.DuckDBTypeId.UUID: {
      if (typeof value !== "string") {
        return invalid(`${name}: expected a UUID string, received ${describeValue(value)}`)
      }
      if (!uuidPattern.test(value)) {
        return invalid(`${name}: ${JSON.stringify(value)} is not a UUID string`)
      }
      return Duckdb.jsToDuckDBValue(value as never, Duckdb.UUID as never)
    }
    case Duckdb.DuckDBTypeId.VARIANT: {
      if (
        typeof value === "string" || typeof value === "number" || typeof value === "bigint" ||
        typeof value === "boolean"
      ) {
        return Duckdb.variantValue(value)
      }
      return invalid(`${name}: expected a string, number, bigint or boolean; encode JSON as a string`)
    }
    case Duckdb.DuckDBTypeId.SQLNULL:
      return invalid(`${name}: only null can be encoded`)
    case Duckdb.DuckDBTypeId.TIME_TZ:
      return invalid(`${name}: bind a DuckDBTimeTZValue produced by timeTZValue`)
    default:
      return unsupported(`${name}: no codec is defined for this type`)
  }
}

const unwrapUnion = (
  value: unknown,
  type: Duckdb.DuckDBUnionType
): { readonly tag: string; readonly value: unknown } => {
  if (value instanceof Duckdb.DuckDBUnionValue) {
    return { tag: value.tag, value: value.value }
  }
  if (value === null || typeof value !== "object" || !("tag" in value) || !("value" in value)) {
    return invalid(`${typeName(type)}: expected { tag, value } or a DuckDBUnionValue`)
  }
  const tag = (value as { readonly tag: unknown }).tag
  if (typeof tag !== "string" || type.tagMemberIndexes[tag] === undefined) {
    return invalid(`${typeName(type)}: unknown tag ${String(tag)}`)
  }
  return { tag, value: (value as { readonly value: unknown }).value }
}

/**
 * Converts a JavaScript value into the `@duckdb/node-api` representation for a
 * DuckDB type.
 *
 * **Details**
 *
 * With a type, the value is validated against it and the accepted JavaScript
 * shapes are the ones documented in `TYPES.md`. Without a type, only values the
 * driver can infer on its own pass through: `null`, `undefined`, booleans,
 * numbers, bigints, strings and already-converted `DuckDB*Value` wrappers.
 * Passing a `Date`, an array, a plain object or a `Uint8Array` without a type
 * raises a {@link DuckdbCodecError} with reason `"MissingType"`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const encodeValue = (value: unknown, type?: Duckdb.DuckDBType): Duckdb.DuckDBValue => {
  if (value === null || value === undefined) return null
  if (isDuckDBWrapper(value)) return value as Duckdb.DuckDBValue
  if (type === undefined) {
    if (inferValueType(value) !== undefined) return value as Duckdb.DuckDBValue
    throw new DuckdbCodecError({
      message: `DuckdbTypeCodec: ${
        describeValue(value)
      } requires an explicit DuckDB type; declare the column type or cast the parameter`,
      reason: "MissingType"
    })
  }
  return encodeTyped(value, type)
}

/**
 * Converts a raw `@duckdb/node-api` value into its JavaScript representation
 * for a DuckDB type, matching `getRowObjectsJS`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const decodeValue = (value: Duckdb.DuckDBValue, type: Duckdb.DuckDBType): unknown => {
  if (value === null || value === undefined) return null
  return Duckdb.JSDuckDBValueConverter(value, type, Duckdb.JSDuckDBValueConverter)
}

/**
 * Infers the DuckDB type of a JavaScript scalar, for the cases where the
 * driver can infer a parameter type on its own. Returns `undefined` for
 * values that need an explicit type: `Date`, arrays, plain objects and
 * `Uint8Array`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const inferValueType = (value: unknown): Duckdb.DuckDBType | undefined => {
  switch (typeof value) {
    case "boolean":
      return Duckdb.BOOLEAN
    case "string":
      return Duckdb.VARCHAR
    case "bigint":
      return Duckdb.HUGEINT
    case "number":
      return Number.isSafeInteger(value) ? Duckdb.INTEGER : Duckdb.DOUBLE
    default:
      return undefined
  }
}

/**
 * Deduplicates repeated column names using DuckDB's `a` / `a:1` rule.
 *
 * **Details**
 *
 * The first occurrence keeps its name and each later occurrence gets `:<n>`,
 * with `n` starting at 1. This is the same rule the driver applies in
 * `deduplicatedColumnNames()`, re-exported here so callers can reason about
 * row keys without opening a result.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const deduplicatedColumnNames = (columnNames: ReadonlyArray<string>): ReadonlyArray<string> => {
  const counts: Record<string, number> = {}
  return columnNames.map((columnName) => {
    const count = (counts[columnName] ?? 0) + 1
    counts[columnName] = count
    return count > 1 ? `${columnName}:${count - 1}` : columnName
  })
}
