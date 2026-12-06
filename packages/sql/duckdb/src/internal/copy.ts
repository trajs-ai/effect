import * as Data from "effect/Data"
import * as Statement from "effect/sql/Statement"
import type { DuckdbCopyFromOptions } from "../DuckdbCopy.ts"
import { quoteString } from "./sql.ts"

// Public surface: re-exported as `DuckdbCopy.format`, so it cannot be stripped.
/** A file format `COPY ... FROM` understands. */
export type DuckdbCopyFormat = "csv" | "parquet" | "json" | "jsonl"

interface DuckdbCopyStatement {
  readonly sql: string
  readonly params: ReadonlyArray<unknown>
}

/** @internal */
export class DuckdbCopyError extends Data.TaggedError("DuckdbCopyError")<{
  readonly message: string
  readonly reason: "EmptySource" | "InvalidOption" | "InvalidFormat"
}> {}

const fail = (reason: DuckdbCopyError["reason"], message: string): never => {
  throw new DuckdbCopyError({ message: `DuckdbClient: ${message}`, reason })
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

/** @internal */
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
