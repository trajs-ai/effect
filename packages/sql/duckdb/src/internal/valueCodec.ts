/**
 * The value-level decision behind `DuckdbTypeCodec.encodeValue`.
 *
 * **Details**
 *
 * `inferValueType` reports the DuckDB type the driver can infer for a
 * JavaScript scalar. It is internal: users encode through
 * `DuckdbTypeCodec.encodeValue`, which applies the same rule.
 *
 * @internal
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"

/**
 * Infers the DuckDB type of a JavaScript scalar, for the cases where the
 * driver can infer a parameter type on its own. Returns `undefined` for
 * values that need an explicit type: `Date`, arrays, plain objects and
 * `Uint8Array`.
 *
 * @internal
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
