import type * as Duckdb from "@duckdb/node-api"
import { DuckdbCodecError, encodeValue } from "../DuckdbTypeCodec.ts"

/** @internal */
export type PreparedRun<A> = (prepared: Duckdb.DuckDBPreparedStatement) => Promise<A>

// A single placeholder whose type cannot be inferred (`select ? as x`) throws;
// the caller records `undefined` and lets `encodeValue` decide whether the value
// can still be bound by driver inference.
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

/** @internal */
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

// Parameter types read from a prepare, or the prepare failure when the engine
// rejected the statement.
type ParameterInference =
  | { readonly types: ReadonlyArray<Duckdb.DuckDBType | undefined>; readonly failure?: undefined }
  | { readonly types?: undefined; readonly failure: unknown }

// The unprepared fallback: it prepares separately, so it is only used for text
// the engine cannot extract as a single statement. `prepare` can fail for a
// statement the driver rejects at prepare time; the failure is returned so
// `encodeParameters` can surface it when a value needs the missing type, while
// driver-inferred values still reach execution and receive the engine's error
// there.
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

/** @internal */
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
