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
 * inserts `NULL` for a column a row omits. Identifiers are quoted segment by
 * segment, and every value is a bind parameter.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type * as SqlClient from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"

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
   * Raw `RETURNING` projection appended to the statement, such as `"id"`.
   */
  readonly returning?: string | undefined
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
 * Escapes one DuckDB identifier.
 *
 * @stability unstable
 * @category utilities
 * @since 4.0.0
 */
const escapeSegment = (value: string): string => `"${value.replaceAll("\"", "\"\"")}"`

/**
 * Escapes a DuckDB identifier, quoting every dotted segment.
 *
 * @stability unstable
 * @category utilities
 * @since 4.0.0
 */
export const escapeIdentifier = (value: string): string => value.split(".").map(escapeSegment).join(".")

/**
 * Escapes a DuckDB string literal.
 *
 * @stability unstable
 * @category utilities
 * @since 4.0.0
 */
export const escapeString = (value: string): string => `'${value.replaceAll("'", "''")}'`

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
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const insertQuery = (options: DuckdbInsertOptions): DuckdbInsertStatement => {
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

  const params: Array<unknown> = rows.flat()
  const table = escapeIdentifier(options.table)
  const columnList = columns.map(escapeIdentifier).join(", ")
  const tuples = rows.map((row) => `(${row.map(() => "?").join(", ")})`).join(", ")
  const orPrefix = options.or === undefined ? "" : `or ${options.or} `

  let sql = byName
    ? `insert ${orPrefix}into ${table} by name select * from (values ${tuples}) as "values" (${columnList})`
    : `insert ${orPrefix}into ${table} (${columnList}) values ${tuples}`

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
    sql += " on conflict"
    if (conflict.columns !== undefined && conflict.columns.length > 0) {
      sql += ` (${conflict.columns.map(escapeIdentifier).join(", ")})`
    }
    if (conflict.action === "nothing") {
      sql += " do nothing"
    } else {
      const assignments = Object.entries(conflict.set)
      sql += ` do update set ${assignments.map(([column]) => `${escapeIdentifier(column)} = ?`).join(", ")}`
      params.push(...assignments.map(([, value]) => value))
    }
  }

  if (options.returning !== undefined) {
    if (options.returning.trim().length === 0) {
      return fail("InvalidOption", "returning must not be empty")
    }
    sql += ` returning ${options.returning}`
  }

  return { sql, params }
}

/**
 * Executes {@link insertQuery} with the given SQL client and returns the
 * `RETURNING` rows, or an empty array when no projection is requested.
 *
 * @stability unstable
 * @category combinators
 * @since 4.0.0
 */
export const insert = <A extends object = Readonly<Record<string, unknown>>>(
  client: SqlClient.SqlClient,
  options: DuckdbInsertOptions
): Effect.Effect<ReadonlyArray<A>, SqlError> =>
  Effect.try({
    try: () => insertQuery(options),
    catch: (cause) =>
      new SqlError({
        reason: new UnknownError({
          message: cause instanceof Error ? cause.message : String(cause),
          operation: "insert",
          cause
        })
      })
  }).pipe(
    Effect.flatMap((query) => client.unsafe<A>(query.sql, query.params))
  )
