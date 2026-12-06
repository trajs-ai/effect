/**
 * Keeps the client's SQL compiler reachable from helpers that receive only the
 * client value, and builds that compiler.
 *
 * **Details**
 *
 * `DuckdbClient.make` builds one compiler per client, so `transformQueryNames`
 * applies to every statement the client runs. `insertQuery` is a method
 * created inside `make` and closes over that compiler, but `copyFrom` is a
 * standalone function whose first argument is the client. This module stores
 * the compiler under a symbol property so `copyFrom` can reach the same
 * compiler, including on the copies returned by `withoutTransforms`, whose
 * `Object.assign` spread carries enumerable symbol keys over.
 *
 * A client that was not created by `make` has no compiler; callers turn that
 * into a `SqlError` instead of assuming a dialect.
 *
 * @internal
 * @since 4.0.0
 */
import * as Statement from "effect/sql/Statement"

const compilerKey = Symbol.for("@effect/sql-duckdb/DuckdbClient/compiler")

/**
 * Attaches `compiler` to `client`. The property is enumerable so a copy of the
 * client (such as `withoutTransforms`) keeps it.
 *
 * @internal
 * @since 4.0.0
 */
export const attachCompiler = (client: object, compiler: Statement.Compiler): void => {
  Object.defineProperty(client, compilerKey, {
    value: compiler,
    enumerable: true,
    configurable: false,
    writable: false
  })
}

/**
 * Returns the compiler attached by {@link attachCompiler}, or `undefined` when
 * `client` was not created by `DuckdbClient.make`.
 *
 * @internal
 * @since 4.0.0
 */
export const compilerOf = (client: object): Statement.Compiler => {
  const compiler = (client as { readonly [compilerKey]?: Statement.Compiler })[compilerKey]
  if (compiler === undefined) {
    throw new Error(
      "DuckdbClient: the value is not a DuckDB client created by `DuckdbClient.make`, so it has no DuckDB compiler"
    )
  }
  return compiler
}

/**
 * Creates the SQL statement compiler for DuckDB.
 *
 * **Details**
 *
 * The canonical placeholder is `?`, DuckDB's auto-incrementing positional
 * form. Every interpolated value produces exactly one `?` and one entry in the
 * bind array, so placeholders and binds line up one to one by construction.
 * `$1` and `$name` stay available in hand-written SQL, because DuckDB accepts
 * them and the compiler never rewrites literal text; Effect's template API has
 * no way to name a parameter, so `?` is the only form it emits.
 *
 * Identifiers are wrapped in `"`, embedded quotes are doubled, and every dotted
 * segment is quoted separately, so `catalog.schema.table` becomes
 * `"catalog"."schema"."table"` and the case the identifier was defined with is
 * preserved.
 *
 * The compiler borrows the `sqlite` dialect name: DuckDB accepts the same
 * `?` placeholders, `RETURNING` and `ON CONFLICT` shapes, and the shared
 * helpers (`sql.onDialect`, `sql.in`) then choose the branch that matches.
 *
 * The `?` placeholder, identifier escaping and identifier transform come from
 * `Statement.makeCompilerSqlite`; only `updateValues` differs, so this module
 * passes a DuckDB-specific hook instead of keeping a second copy of the shared
 * compiler.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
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
