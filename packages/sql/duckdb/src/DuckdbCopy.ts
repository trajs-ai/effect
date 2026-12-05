/**
 * Builders and helpers for DuckDB `COPY ... FROM` statements.
 *
 * **Details**
 *
 * `COPY` is the fastest way to load a CSV, Parquet or JSON file into a table.
 * The source path is always a bind parameter, so a path that comes from user
 * input cannot change the statement — DuckDB reads it as a path (or glob), not
 * as SQL. Option keys are restricted to plain identifiers and option values are
 * rendered as validated literals, because DuckDB does not accept parameters in
 * the `COPY` option list.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type * as SqlClient from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { escapeIdentifier, escapeString } from "./DuckdbInsert.ts"

/**
 * A file format `COPY ... FROM` understands.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbCopyFormat = "csv" | "parquet" | "json" | "jsonl"

/**
 * Options accepted by {@link copyFromQuery}.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbCopyFromOptions {
  /**
   * Target table. Dotted names are quoted per segment.
   */
  readonly table: string
  /**
   * Source path or glob. It is always bound as a parameter, never interpolated
   * into the SQL text.
   */
  readonly from: string
  /**
   * File format. Omit it to let DuckDB infer the format from the file
   * extension.
   */
  readonly format?: DuckdbCopyFormat | undefined
  /**
   * Read the first line of a CSV/JSON file as column names.
   */
  readonly header?: boolean | undefined
  /**
   * Extra `COPY` options, such as `delim`, `quote`, `nullstr` or
   * `compression`. Keys must be plain identifiers; string values are escaped
   * as SQL string literals.
   */
  readonly options?: Readonly<Record<string, string | number | bigint | boolean>> | undefined
}

/**
 * A compiled `COPY ... FROM` statement and its bind parameters.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbCopyStatement {
  readonly sql: string
  readonly params: ReadonlyArray<unknown>
}

/**
 * Failure raised while compiling a `COPY` helper.
 *
 * @stability unstable
 * @category errors
 * @since 4.0.0
 */
export class DuckdbCopyError extends Data.TaggedError("DuckdbCopyError")<{
  readonly message: string
  readonly reason: "EmptySource" | "InvalidOption" | "InvalidFormat"
}> {}

const fail = (reason: DuckdbCopyError["reason"], message: string): never => {
  throw new DuckdbCopyError({ message: `DuckdbCopy: ${message}`, reason })
}

const FORMATS: ReadonlyArray<DuckdbCopyFormat> = ["csv", "parquet", "json", "jsonl"]
const OPTION_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const FORMAT_VALUE = /^[A-Za-z_][A-Za-z0-9_]*$/

const optionValue = (key: string, value: string | number | bigint | boolean): string => {
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return fail("InvalidOption", `option ${JSON.stringify(key)} must be a finite number`)
    }
    return String(value)
  }
  if (typeof value === "bigint") return value.toString()
  return escapeString(value)
}

/**
 * Compiles a `COPY ... FROM` statement. The source path is a bind parameter,
 * so a path coming from user input cannot change the statement.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const copyFromQuery = (options: DuckdbCopyFromOptions): DuckdbCopyStatement => {
  if (options.from.length === 0) {
    return fail("EmptySource", "`from` must be a non-empty path or glob")
  }
  if (options.table.length === 0) {
    return fail("InvalidOption", "table must be a non-empty name")
  }

  const clauses: Array<string> = []
  if (options.format !== undefined) {
    if (!FORMATS.includes(options.format)) {
      return fail("InvalidFormat", `unknown COPY format ${JSON.stringify(options.format)}`)
    }
    clauses.push(`format ${options.format}`)
  }
  if (options.header !== undefined) {
    clauses.push(`header ${options.header ? "true" : "false"}`)
  }
  if (options.options !== undefined) {
    for (const [key, value] of Object.entries(options.options)) {
      if (!OPTION_KEY.test(key)) {
        return fail("InvalidOption", `option key ${JSON.stringify(key)} is not a plain identifier`)
      }
      if (key.toLowerCase() === "format") {
        if (typeof value !== "string" || !FORMAT_VALUE.test(value)) {
          return fail("InvalidFormat", `format option ${JSON.stringify(String(value))} is not a plain identifier`)
        }
        clauses.push(`format ${value}`)
        continue
      }
      clauses.push(`${key} ${optionValue(key, value)}`)
    }
  }

  const optionsSql = clauses.length === 0 ? "" : ` (${clauses.join(", ")})`
  return {
    sql: `copy ${escapeIdentifier(options.table)} from ?${optionsSql}`,
    params: [options.from]
  }
}

/**
 * Executes {@link copyFromQuery} against the given client.
 *
 * @stability unstable
 * @category combinators
 * @since 4.0.0
 */
export const copyFrom = (
  client: SqlClient.SqlClient,
  options: DuckdbCopyFromOptions
): Effect.Effect<void, SqlError> =>
  Effect.try({
    try: () => copyFromQuery(options),
    catch: (cause) =>
      new SqlError({
        reason: new UnknownError({
          message: cause instanceof Error ? cause.message : String(cause),
          operation: "copyFrom",
          cause
        })
      })
  }).pipe(
    Effect.flatMap((query) => client.unsafe(query.sql, query.params)),
    Effect.asVoid
  )
