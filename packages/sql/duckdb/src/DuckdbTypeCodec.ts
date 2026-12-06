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
 * - {@link encodeValue} accepts the JavaScript shape documented in `docs/TYPES.md`
 *   and validates it against the target `DuckDBType`, producing a
 *   `DuckDBValue` that the driver can bind.
 * - the driver's reader converts every `DuckDBValue` to the JavaScript shape
 *   `getRowObjectsJS` produces.
 *
 * DuckDB's duplicate-column rule (`a` / `a:1`) is not re-implemented here: the
 * driver owns it in `DuckDBResultReader.deduplicatedColumnNames()`.
 *
 * Encoding prefers the parameter type the driver infers for a prepared
 * statement. Only values that the driver can infer on its own (booleans,
 * numbers, bigints, strings) are passed through when no type is available;
 * `Date`, arrays, plain objects and `Uint8Array` fail with
 * `DuckdbCodecError` instead of reaching the driver's
 * `Cannot create values of type ANY` error.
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
   * **Details**
   *
   * `reason` separates the cases a caller can act on: `"MissingType"` when a
   * value needs an explicit column type, `"InvalidValue"` when the value does not
   * fit the target type, and `"UnsupportedType"` when the type has no codec.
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
 * With a type, the value is validated against it and the accepted JavaScript
 * shapes are the ones documented in `docs/TYPES.md`. Without a type, only values the
 * driver can infer on its own pass through: `null`, `undefined`, booleans,
 * numbers, bigints, strings and already-converted `DuckDB*Value` wrappers.
 * Passing a `Date`, an array, a plain object or a `Uint8Array` without a type
 * raises a `DuckdbCodecError` with reason `"MissingType"`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const encodeValue = (value: unknown, type?: Duckdb.DuckDBType): Duckdb.DuckDBValue => encode(value, type)
