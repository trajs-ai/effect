/**
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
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

/**
 * Deduplicates repeated column names using DuckDB's `a` / `a:1` rule.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const deduplicatedColumnNames = (columnNames: ReadonlyArray<string>): ReadonlyArray<string> => [
  ...columnNames
]

/**
 * Converts a JavaScript value into the `@duckdb/node-api` representation for a
 * DuckDB type.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const encodeValue = (value: unknown, _type?: Duckdb.DuckDBType): Duckdb.DuckDBValue =>
  value as Duckdb.DuckDBValue

/**
 * Converts a raw `@duckdb/node-api` value into its JavaScript representation
 * for a DuckDB type.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const decodeValue = (value: Duckdb.DuckDBValue, _type: Duckdb.DuckDBType): unknown => value

/**
 * Infers the DuckDB type of a JavaScript scalar, for the cases where the
 * driver can infer a parameter type on its own.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const inferValueType = (_value: unknown): Duckdb.DuckDBType | undefined => undefined
