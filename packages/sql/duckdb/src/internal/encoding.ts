/**
 * Type-directed DuckDB value encoder.
 *
 * **Details**
 *
 * Turns a JavaScript value into the `@duckdb/node-api` representation for a
 * target `DuckDBType`, rejecting shapes the driver would only fail on later.
 * `DuckdbTypeCodec.encodeValue` is the public entry point; this module holds
 * the error type and the encoder it delegates to. Scalar range and text
 * handling lives in `encodingHelpers.ts`.
 *
 * @internal
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import * as Data from "effect/Data"
import {
  decimalScaled,
  describeValue,
  encodeInteger,
  integerLike,
  isDuckDBWrapper,
  mapEntries,
  timeMicros,
  uuidPattern
} from "./encodingHelpers.ts"
import { inferValueType } from "./valueCodec.ts"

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
  throw new DuckdbCodecError({ message: `DuckdbClient: ${message}`, reason: "InvalidValue" })
}

const unsupported = (message: string): never => {
  throw new DuckdbCodecError({ message: `DuckdbClient: ${message}`, reason: "UnsupportedType" })
}

const typeName = (type: Duckdb.DuckDBType): string => type.toString()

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

const encodeTyped = (value: unknown, type: Duckdb.DuckDBType): Duckdb.DuckDBValue => {
  const name = typeName(type)
  if (type instanceof Duckdb.DuckDBDecimalType) {
    return Duckdb.decimalValue(decimalScaled(value, type.width, type.scale, invalid), type.width, type.scale)
  }
  if (type instanceof Duckdb.DuckDBListType || type instanceof Duckdb.DuckDBArrayType) {
    if (!Array.isArray(value)) {
      return invalid(`${name}: expected an array, received ${describeValue(value)}`)
    }
    const items = value.map((item) => encode(item, type.valueType))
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
      return Duckdb.tupleValue(value.map((item, index) => encode(item, type.entryTypes[index])))
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return invalid(`${name}: expected a plain object, received ${describeValue(value)}`)
    }
    const entries: Record<string, Duckdb.DuckDBValue> = {}
    for (const entryName of type.entryNames) {
      if (!(entryName in value)) {
        return invalid(`${name}: missing entry ${JSON.stringify(entryName)}`)
      }
      entries[entryName] = encode((value as Record<string, unknown>)[entryName], type.typeForEntry(entryName))
    }
    return Duckdb.structValue(entries)
  }
  if (type instanceof Duckdb.DuckDBMapType) {
    const entries = mapEntries(value, invalid).map(([key, entryValue]) => ({
      key: encode(key, type.keyType),
      value: encode(entryValue, type.valueType)
    }))
    return Duckdb.mapValue(entries)
  }
  if (type instanceof Duckdb.DuckDBUnionType) {
    const union = unwrapUnion(value, type)
    return Duckdb.unionValue(union.tag, encode(union.value, type.memberTypeForTag(union.tag)))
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
      return encodeInteger(value, type, invalid, unsupported)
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
      return Duckdb.jsToDuckDBValue(value, type)
    }
    case Duckdb.DuckDBTypeId.TIME:
      return Duckdb.timeValue(timeMicros(value, invalid))
    case Duckdb.DuckDBTypeId.TIME_NS:
      return Duckdb.timeNSValue(timeMicros(value, invalid) * BigInt(1_000))
    case Duckdb.DuckDBTypeId.INTERVAL: {
      if (value === null || typeof value !== "object") {
        return invalid(`${name}: expected an object with months, days and micros`)
      }
      const interval = value as { readonly months?: unknown; readonly days?: unknown; readonly micros?: unknown }
      const months = toBigInt(interval.months ?? 0, `${name} months`)
      const days = toBigInt(interval.days ?? 0, `${name} days`)
      const micros = toBigInt(interval.micros ?? BigInt(0), `${name} micros`)
      return Duckdb.intervalValue(Number(months), Number(days), micros)
    }
    case Duckdb.DuckDBTypeId.UUID: {
      if (typeof value !== "string") {
        return invalid(`${name}: expected a UUID string, received ${describeValue(value)}`)
      }
      if (!uuidPattern.test(value)) {
        return invalid(`${name}: ${JSON.stringify(value)} is not a UUID string`)
      }
      return Duckdb.jsToDuckDBValue(value, Duckdb.UUID)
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

const toBigInt = (value: unknown, name: string): bigint => integerLike(value, name, invalid)

/**
 * Encodes `value` for `type`, or passes through values the driver can infer.
 *
 * @internal
 * @since 4.0.0
 */
export const encode = (value: unknown, type?: Duckdb.DuckDBType): Duckdb.DuckDBValue => {
  if (value === null || value === undefined) return null
  if (isDuckDBWrapper(value)) return value as Duckdb.DuckDBValue
  if (type === undefined) {
    if (inferValueType(value) !== undefined) return value as Duckdb.DuckDBValue
    throw new DuckdbCodecError({
      message: `DuckdbClient: ${
        describeValue(value)
      } requires an explicit DuckDB type; declare the column type or cast the parameter`,
      reason: "MissingType"
    })
  }
  return encodeTyped(value, type)
}
