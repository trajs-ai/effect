/**
 * Conversion between DuckDB types and JavaScript values. Values are validated
 * against the target `DuckDBType` before they are bound.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import { encode } from "./internal/encoding.ts"

export {
  /**
   * Failure raised while encoding a parameter or decoding a result value.
   *
   * @stability unstable
   * @category errors
   * @since 4.0.0
   */
  DuckdbCodecError
} from "./internal/encoding.ts"

/**
 * Converts a JavaScript value into the `@duckdb/node-api` representation for a
 * DuckDB type.
 *
 * **Details**
 *
 * Without a type, only values the driver can infer on its own pass through:
 * `null`, `undefined`, booleans, numbers, bigints, strings and `DuckDB*Value`
 * wrappers. A `Date`, array, plain object or `Uint8Array` without a type raises
 * a `DuckdbCodecError` with reason `"MissingType"`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const encodeValue = (value: unknown, type?: Duckdb.DuckDBType): Duckdb.DuckDBValue => encode(value, type)
