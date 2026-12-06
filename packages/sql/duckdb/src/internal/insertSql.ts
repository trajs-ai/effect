/**
 * Compiler for the bulk `INSERT` helper.
 *
 * **Details**
 *
 * Validates `DuckdbInsert.insertQuery` options and renders the statement as
 * `Statement` segments, so identifiers go through the client compiler and every
 * value is a bound parameter. The public module owns the option types and the
 * documented signature; this module owns the checks and the SQL text.
 *
 * @internal
 * @since 4.0.0
 */
import * as Data from "effect/Data"
import * as Statement from "effect/sql/Statement"
import type { DuckdbInsertOptions, DuckdbInsertStatement } from "../DuckdbInsert.ts"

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
  throw new DuckdbInsertError({ message: `DuckdbClient: ${message}`, reason })
}

const distinctColumns = (values: ReadonlyArray<Record<string, unknown>>): Array<string> => {
  const columns: Array<string> = []
  for (const row of values) {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) columns.push(key)
    }
  }
  return columns
}

const resolveColumns = (options: DuckdbInsertOptions): Array<string> => {
  const byName = options.byName === true
  const columns = options.columns !== undefined
    ? [...options.columns]
    : byName
    ? distinctColumns(options.values)
    : Object.keys(options.values[0])
  if (columns.length === 0) {
    return fail("InvalidOption", "no columns to insert")
  }
  return columns
}

const resolveRows = (
  options: DuckdbInsertOptions,
  columns: ReadonlyArray<string>
): ReadonlyArray<ReadonlyArray<unknown>> =>
  options.values.map((row, index) => {
    for (const key of Object.keys(row)) {
      if (!columns.includes(key)) {
        return fail("UnknownColumn", `row ${index} contains unknown column ${JSON.stringify(key)}`)
      }
    }
    const cellValues: Array<unknown> = []
    for (const column of columns) {
      if (!Object.hasOwn(row, column)) {
        if (options.byName !== true) {
          return fail("MissingColumn", `row ${index} is missing column ${JSON.stringify(column)}`)
        }
        cellValues.push(null)
        continue
      }
      cellValues.push(row[column])
    }
    return cellValues
  })

const validateConflictTarget = (
  options: DuckdbInsertOptions,
  columns: ReadonlyArray<string>
): void => {
  const conflict = options.onConflict
  if (conflict === undefined || conflict.columns === undefined) return
  for (const column of conflict.columns) {
    if (!columns.includes(column)) {
      return fail(
        "UnknownColumn",
        `onConflict target column ${JSON.stringify(column)} is not part of the inserted columns`
      )
    }
  }
}

const renderInsert = (
  options: DuckdbInsertOptions,
  columns: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<unknown>>
): Array<Statement.Segment> => {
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
  if (options.byName === true) {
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

  const conflict = options.onConflict
  if (conflict !== undefined) {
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

  return segments
}

/**
 * Validates `options` and compiles the statement through `compiler`.
 *
 * @internal
 * @since 4.0.0
 */
export const insertQuerySql = (
  options: DuckdbInsertOptions,
  compiler: Statement.Compiler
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

  const columns = resolveColumns(options)
  const rows = resolveRows(options, columns)
  validateConflictTarget(options, columns)

  const segments = renderInsert(options, columns, rows)
  const [sql, params] = compiler.compile(Statement.fragment(segments), false)
  return { sql, params }
}
