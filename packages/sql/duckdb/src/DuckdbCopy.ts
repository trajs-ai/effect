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
 * The target table is a compiler segment, so `transformQueryNames` applies on
 * the client path. {@link copyFrom} takes a `DuckdbClient` rather than any
 * `SqlClient`: the statement uses DuckDB syntax, so a client for another
 * dialect must not compile it.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type { SqlError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import type { DuckdbClient } from "./DuckdbClient.ts"
import { compilerOf } from "./internal/compiler.ts"
import { compileAndRun } from "./internal/execute.ts"
import { quoteString } from "./internal/sql.ts"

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
  return quoteString(value)
}

/**
 * Compiles a `COPY ... FROM` statement. The source path is a bind parameter,
 * so a path coming from user input cannot change the statement.
 *
 * **Details**
 *
 * The table name is compiled as an identifier through `compiler`, so a client
 * using `transformQueryNames` renames it like any other identifier. The
 * default compiler applies no transform; pass the client's compiler via
 * {@link copyFrom}.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const copyFromQuery = (
  options: DuckdbCopyFromOptions,
  compiler: Statement.Compiler = Statement.makeCompilerSqlite()
): DuckdbCopyStatement => {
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

  const segments: Array<Statement.Segment> = [
    Statement.literal("copy "),
    Statement.identifier(options.table),
    Statement.literal(" from "),
    Statement.parameter(options.from)
  ]
  if (clauses.length > 0) {
    segments.push(Statement.literal(` (${clauses.join(", ")})`))
  }

  const [sql, params] = compiler.compile(Statement.fragment(segments), false)
  return { sql, params }
}

/**
 * Executes {@link copyFromQuery} against a DuckDB client.
 *
 * **Details**
 *
 * Only a `DuckdbClient` is accepted: the statement is DuckDB syntax and the
 * client's compiler is what renders the target table. Passing a client for
 * another dialect is a type error, and a value that was not created by
 * `DuckdbClient.make` fails with a `SqlError` instead of running DuckDB SQL on
 * it.
 *
 * @stability unstable
 * @category combinators
 * @since 4.0.0
 */
export const copyFrom = (
  client: DuckdbClient,
  options: DuckdbCopyFromOptions
): Effect.Effect<void, SqlError> =>
  compileAndRun(client, "copyFrom", () => copyFromQuery(options, compilerOf(client))).pipe(Effect.asVoid)
