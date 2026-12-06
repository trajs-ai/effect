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
import * as Data from "effect/Data"
import * as Statement from "effect/sql/Statement"
import { quoteIdentifier, quoteString } from "./internal/sql.ts"

/**
 * Conflict handling for {@link insertQuery}.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbInsertConflict =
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

/**
 * Failure raised while compiling an `INSERT` helper.
 *
 * @stability unstable
 * @category errors
 * @since 4.0.0
 */
export class DuckdbInsertError extends Data.TaggedError("DuckdbInsertError")<{
  readonly message: string
  readonly reason:
    | "EmptyValues"
    | "ColumnMismatch"
    | "MissingColumn"
    | "UnknownColumn"
    | "ConflictingOptions"
    | "InvalidOption"
}> {}

const fail = (
  reason: DuckdbInsertError["reason"],
  message: string
): never => {
  throw new DuckdbInsertError({ message: `DuckdbInsert: ${message}`, reason })
}

/**
 * Escapes a DuckDB identifier, quoting every dotted segment.
 *
 * @stability unstable
 * @category utilities
 * @since 4.0.0
 */
export const escapeIdentifier = quoteIdentifier

/**
 * Escapes a DuckDB string literal.
 *
 * @stability unstable
 * @category utilities
 * @since 4.0.0
 */
export const escapeString = quoteString

const distinctColumns = (values: ReadonlyArray<Record<string, unknown>>): Array<string> => {
  const columns: Array<string> = []
  for (const row of values) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key)
    }
  }
  return columns
}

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
): DuckdbInsertStatement => {
  if (options.table.length === 0) {
    return fail("InvalidOption", "table must be a non-empty name")
  }
  if (options.values.length === 0) {
    return fail("EmptyValues", "values must contain at least one row")
  }
  if (options.or !== undefined && options.onConflict !== undefined) {
    return fail("ConflictingOptions", "`or` and `onConflict` cannot be combined")
  }
  if (options.columns !== undefined && options.columns.length === 0) {
    return fail("InvalidOption", "columns must not be empty")
  }
  if (options.returning !== undefined && options.returning.length === 0) {
    return fail("InvalidOption", "returning must not be empty")
  }
  if (
    options.onConflict !== undefined && options.onConflict.action === "update" &&
    Object.keys(options.onConflict.set).length === 0
  ) {
    return fail("InvalidOption", "onConflict.update requires at least one assignment")
  }

  const byName = options.byName === true
  const columns = options.columns !== undefined
    ? [...options.columns]
    : byName
    ? distinctColumns(options.values)
    : Object.keys(options.values[0])

  if (columns.length === 0) {
    return fail("InvalidOption", "no columns to insert")
  }

  const rows = options.values.map((row, index) => {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) {
        return fail("UnknownColumn", `row ${index} contains unknown column ${JSON.stringify(key)}`)
      }
    }
    const cellValues: Array<unknown> = []
    for (const column of columns) {
      if (!Object.hasOwn(row, column)) {
        if (!byName) {
          return fail("MissingColumn", `row ${index} is missing column ${JSON.stringify(column)}`)
        }
        cellValues.push(null)
        continue
      }
      cellValues.push(row[column])
    }
    return cellValues
  })

  const segments: Array<Statement.Segment> = []
  const text = (sql: string) => segments.push(Statement.literal(sql))
  const identifier = (name: string) => segments.push(Statement.identifier(name))
  const tuple = (row: ReadonlyArray<unknown>) => {
    text("(")
    row.forEach((value, index) => {
      if (index > 0) text(", ")
      segments.push(Statement.parameter(value))
    })
    text(")")
  }

  const orPrefix = options.or === undefined ? "" : `or ${options.or} `
  text(`insert ${orPrefix}into `)
  identifier(options.table)
  if (byName) {
    text(" by name select * from (values ")
    rows.forEach((row, index) => {
      if (index > 0) text(", ")
      tuple(row)
    })
    text(`) as "values" (`)
    columns.forEach((column, index) => {
      if (index > 0) text(", ")
      identifier(column)
    })
    text(")")
  } else {
    text(" (")
    columns.forEach((column, index) => {
      if (index > 0) text(", ")
      identifier(column)
    })
    text(") values ")
    rows.forEach((row, index) => {
      if (index > 0) text(", ")
      tuple(row)
    })
  }

  if (options.onConflict !== undefined) {
    const conflict = options.onConflict
    if (conflict.columns !== undefined) {
      for (const column of conflict.columns) {
        if (!columns.includes(column)) {
          return fail(
            "UnknownColumn",
            `onConflict target column ${JSON.stringify(column)} is not part of the inserted columns`
          )
        }
      }
    }
    text(" on conflict")
    if (conflict.columns !== undefined && conflict.columns.length > 0) {
      text(" (")
      conflict.columns.forEach((column, index) => {
        if (index > 0) text(", ")
        identifier(column)
      })
      text(")")
    }
    if (conflict.action === "nothing") {
      text(" do nothing")
    } else {
      text(" do update set ")
      Object.entries(conflict.set).forEach(([column, value], index) => {
        if (index > 0) text(", ")
        identifier(column)
        text(" = ")
        segments.push(Statement.parameter(value))
      })
    }
  }

  if (options.returning !== undefined) {
    text(" returning ")
    options.returning.forEach((column, index) => {
      if (index > 0) text(", ")
      identifier(column)
    })
  }

  const [sql, params] = compiler.compile(Statement.fragment(segments), false)
  return { sql, params }
}
