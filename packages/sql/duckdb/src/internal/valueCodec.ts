import * as Duckdb from "@duckdb/node-api"

/** @internal */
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
