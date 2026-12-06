import * as Statement from "effect/sql/Statement"

const compilerKey = Symbol.for("@effect/sql-duckdb/DuckdbClient/compiler")

/** @internal */
export const attachCompiler = (client: object, compiler: Statement.Compiler): void => {
  Object.defineProperty(client, compilerKey, {
    value: compiler,
    enumerable: true,
    configurable: false,
    writable: false
  })
}

/** @internal */
export const compilerOf = (client: object): Statement.Compiler => {
  const compiler = (client as { readonly [compilerKey]?: Statement.Compiler })[compilerKey]
  if (compiler === undefined) {
    throw new Error(
      "DuckdbClient: the value is not a DuckDB client created by `DuckdbClient.make`, so it has no DuckDB compiler"
    )
  }
  return compiler
}

/** @internal */
export const makeCompiler = (transform?: (_: string) => string): Statement.Compiler =>
  Statement.makeCompilerSqlite(transform, duckdbOnRecordUpdate)

const duckdbOnRecordUpdate: Statement.CompilerOptions["onRecordUpdate"] = (
  placeholders,
  alias,
  columns,
  values,
  returning
) => [
  `(values ${placeholders}) AS ${alias}${columns}${returning ? ` RETURNING ${returning[0]}` : ""}`,
  returning ? values.flat().concat(returning[1]) : values.flat()
]
