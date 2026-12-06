/**
 * The parameter bridge between Effect's binds and `@duckdb/node-api`.
 *
 * **Details**
 *
 * DuckDB infers a type for each `?` placeholder when it prepares a statement,
 * and `encodeValue` needs that type to encode a `Date`, an array, a plain
 * object or a `Uint8Array`. This module reads those types from the prepared
 * statement the caller already has and, for the unprepared fallback, prepares
 * once just to read them.
 *
 * A value the driver can infer on its own still reaches execution when the
 * prepare failed, so DuckDB reports the real SQL problem instead of a codec's
 * `MissingType`.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import { DuckdbCodecError, encodeValue } from "../DuckdbTypeCodec.ts"

/**
 * Runs one prepared statement after its parameters have been bound.
 *
 * @internal
 * @since 4.0.0
 */
export type PreparedRun<A> = (prepared: Duckdb.DuckDBPreparedStatement) => Promise<A>

/**
 * Reads the type DuckDB inferred for one placeholder. A single placeholder
 * whose type cannot be inferred (`select ? as x`) throws; the caller records
 * `undefined` and lets {@link encodeValue} decide whether the value can still
 * be bound by driver inference.
 *
 * @internal
 * @since 4.0.0
 */
const parameterType = (
  prepared: Duckdb.DuckDBPreparedStatement,
  index: number
): Duckdb.DuckDBType | undefined => {
  try {
    return prepared.parameterType(index)
  } catch {
    return undefined
  }
}

/**
 * Runs a single prepared statement.
 *
 * The statement comes from `extractStatements`, so DuckDB parses and plans the
 * SQL exactly once per execution; the types read from that same prepared
 * statement encode `Date`, array, struct and `BLOB` parameters, and binding
 * uses the encoded values directly. `destroySync` runs in `finally` so an
 * interrupted or failed execution still releases the statement.
 *
 * @internal
 * @since 4.0.0
 */
export const runPreparedStatement = async <A>(
  extracted: Duckdb.DuckDBExtractedStatements,
  params: ReadonlyArray<unknown>,
  run: PreparedRun<A>
): Promise<A> => {
  const prepared = await extracted.prepare(0)
  try {
    const values = params.map((value, index) => encodeValue(value, parameterType(prepared, index + 1)))
    prepared.bind(values)
    return await run(prepared)
  } finally {
    prepared.destroySync()
  }
}

/**
 * Parameter types read from a prepare, or the prepare failure when the engine
 * rejected the statement.
 */
type ParameterInference =
  | { readonly types: ReadonlyArray<Duckdb.DuckDBType | undefined>; readonly failure?: undefined }
  | { readonly types?: undefined; readonly failure: unknown }

/**
 * Reads the parameter type DuckDB inferred for each placeholder, so a `Date`,
 * array, object or `Uint8Array` can be encoded before binding.
 *
 * This is the unprepared fallback: it prepares separately, so it is only used
 * for text the engine cannot extract as a single statement. `prepare` can fail
 * for a statement the driver rejects at prepare time; the failure is returned
 * so {@link encodeParameters} can surface it when a value needs the missing
 * type, while driver-inferred values still reach execution and receive the
 * engine's error there.
 */
const parameterTypes = async (
  connection: Duckdb.DuckDBConnection,
  sql: string,
  count: number
): Promise<ParameterInference> => {
  let prepared: Duckdb.DuckDBPreparedStatement
  try {
    prepared = await connection.prepare(sql)
  } catch (failure) {
    return { failure }
  }
  try {
    const types: Array<Duckdb.DuckDBType | undefined> = []
    for (let index = 1; index <= count; index++) {
      types.push(parameterType(prepared, index))
    }
    return { types }
  } finally {
    prepared.destroySync()
  }
}

/**
 * Encodes the bind values for an unprepared statement.
 *
 * @internal
 * @since 4.0.0
 */
export const encodeParameters = async (
  connection: Duckdb.DuckDBConnection,
  sql: string,
  params: ReadonlyArray<unknown>
): Promise<Array<Duckdb.DuckDBValue>> => {
  if (params.length === 0) return []
  const inference = await parameterTypes(connection, sql, params.length)
  return params.map((value, index) => {
    try {
      return encodeValue(value, inference.types?.[index])
    } catch (cause) {
      // The prepare error is the engine's own diagnostic: when the value
      // needed a type we could not infer, report that error instead of the
      // codec's MissingType, which would hide the real SQL problem. Values the
      // driver can infer still fall through so execution reports the error.
      if (
        inference.failure !== undefined && cause instanceof DuckdbCodecError && cause.reason === "MissingType"
      ) {
        throw inference.failure
      }
      throw cause
    }
  })
}
