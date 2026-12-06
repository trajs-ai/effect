/**
 * SQL construction and execution for bulk `INSERT` statements.
 *
 * **Details**
 *
 * Effect's template API already expands `sql.insert(rows)` into one multi-row
 * `INSERT`. This module adds what DuckDB needs on top of that: `INSERT ...
 * BY NAME`, `INSERT OR IGNORE` / `INSERT OR REPLACE`, `ON CONFLICT`, and the
 * guarantee that a column mismatch is reported before any SQL reaches the
 * engine.
 *
 * The positional form is strict: every row must carry exactly the declared
 * columns. The `byName` form matches by name, accepts any key order, and
 * inserts `NULL` for a column a row omits.
 *
 * Every identifier is compiled as a `Statement.Identifier` segment and every
 * value as a bound parameter, so the statement goes through the same compiler
 * as the template API: a client's `transformQueryNames` applies, and
 * `RETURNING` names are quoted instead of being spliced into the SQL text.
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
   * Rows to insert. Every row is one `VALUES` tuple; the array must not be
   * empty.
   */
  readonly values: ReadonlyArray<Record<string, unknown>>
  /**
   * Column order for the positional form. Defaults to the keys of the first
   * row. In the default form every row must contain exactly these keys.
   */
  readonly columns?: ReadonlyArray<string> | undefined
  /**
   * Emit `INSERT INTO ... BY NAME SELECT ...`, matching values by column name
   * instead of position. Rows may omit a column, which inserts `NULL`, and may
   * use a different key order.
   */
  readonly byName?: boolean | undefined
  /**
   * `INSERT OR IGNORE` or `INSERT OR REPLACE` handling. Cannot be combined
   * with `onConflict`.
   */
  readonly or?: "ignore" | "replace" | undefined
  /**
   * `ON CONFLICT` clause. Cannot be combined with `or`. In `update` mode the
   * `set` values become bind parameters after the inserted values.
   */
  readonly onConflict?: DuckdbInsertConflict | undefined
  /**
   * Columns to project in a `RETURNING` clause. Each name is compiled as an
   * identifier through the client's compiler, so a name cannot add SQL text.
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
   * **Details**
   *
   * `DuckdbInsert.insertQuery` throws it before any SQL reaches the engine;
   * `DuckdbClient.insertQuery` wraps the same failure in a `SqlError` on the
   * effect's error channel.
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
 * The positional form emits `INSERT INTO table (columns) VALUES (...)`; the
 * `byName` form emits `INSERT INTO table BY NAME SELECT * FROM (VALUES ...) AS
 * "values" (columns)`, which preserves name alignment and accepts a different
 * key order per row.
 *
 * The text is built from compiler segments, not concatenated by hand:
 * identifiers become `Statement.Identifier` segments and values become bound
 * parameters, so the `compiler` (and its name transforms) renders them. Pass
 * the client's compiler via `DuckdbClient.insertQuery` to have
 * `transformQueryNames` apply; the default compiler applies no transform.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const insertQuery = (
  options: DuckdbInsertOptions,
  compiler: Statement.Compiler = Statement.makeCompilerSqlite()
): DuckdbInsertStatement => insertQuerySql(options, compiler)
