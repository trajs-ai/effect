/**
 * SQL construction for multi-row `INSERT` statements with DuckDB's `BY NAME`,
 * `OR IGNORE` / `OR REPLACE` and `ON CONFLICT` clauses.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Statement from "effect/sql/Statement"
import { insertQuerySql } from "./internal/insertSql.ts"

/**
 * Conflict handling for {@link insertQuery}.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
type DuckdbInsertConflict =
  | {
    readonly action: "nothing"
    readonly columns?: ReadonlyArray<string> | undefined
  }
  | {
    readonly action: "update"
    readonly set: Record<string, unknown>
    readonly columns?: ReadonlyArray<string> | undefined
  }

/**
 * Options accepted by {@link insertQuery}.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbInsertOptions {
  /**
   * Target table. Dotted names are quoted per segment.
   */
  readonly table: string
  /**
   * Rows to insert, one `VALUES` tuple per row. The array must not be empty.
   */
  readonly values: ReadonlyArray<Record<string, unknown>>
  /**
   * Column order for the positional form (default: the keys of the first row).
   * Every row must contain exactly these keys.
   */
  readonly columns?: ReadonlyArray<string> | undefined
  /**
   * Emit `INSERT INTO ... BY NAME`, matching values by column name. Rows may
   * omit a column, which inserts `NULL`, and may use a different key order.
   */
  readonly byName?: boolean | undefined
  /**
   * `INSERT OR IGNORE` or `INSERT OR REPLACE` handling. Cannot be combined with
   * `onConflict`.
   */
  readonly or?: "ignore" | "replace" | undefined
  /**
   * `ON CONFLICT` clause. Cannot be combined with `or`.
   */
  readonly onConflict?: DuckdbInsertConflict | undefined
  /**
   * Columns to project in a `RETURNING` clause.
   */
  readonly returning?: ReadonlyArray<string> | undefined
}

/**
 * A compiled `INSERT` statement and its bind parameters.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbInsertStatement {
  readonly sql: string
  readonly params: ReadonlyArray<unknown>
}

export {
  /**
   * Failure raised while compiling an `INSERT` helper.
   *
   * @stability unstable
   * @category errors
   * @since 4.0.0
   */
  DuckdbInsertError
} from "./internal/insertSql.ts"

/**
 * Compiles rows into one multi-row `INSERT` statement.
 *
 * **Details**
 *
 * Identifiers are compiled as `Statement.Identifier` segments and values as
 * bound parameters, so passing a client's compiler makes `transformQueryNames`
 * apply; the default compiler applies no transform.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const insertQuery = (
  options: DuckdbInsertOptions,
  compiler: Statement.Compiler = Statement.makeCompilerSqlite()
): DuckdbInsertStatement => insertQuerySql(options, compiler)
