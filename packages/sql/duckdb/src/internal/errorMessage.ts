/**
 * DuckDB error message parsing and log redaction.
 *
 * **Details**
 *
 * `@duckdb/node-api` 2.0.1 rejects with a plain `Error`: `errorType`, `code`
 * and `errno` are `undefined` and the only signal is the `<Category> Error:`
 * prefix plus the `LINE n:` position block in `message`. Parsing that text is
 * tied to the engine's message format, so it stays internal: the package
 * publishes `SqlError` / `SqlErrorReason` and treats the text as an
 * implementation detail of one engine version.
 *
 * @internal
 * @since 4.0.0
 */

/**
 * Replacement text for a redacted SQL string literal.
 *
 * @internal
 * @since 4.0.0
 */
export const REDACTED_LITERAL = "'?'"

// SQL quotes a string literal with single quotes and escapes an embedded quote
// by doubling it (`'it''s'`), so the body is any run of non-quote characters
// and doubled pairs. The closing quote may be missing: DuckDB echoes the
// failing fragment, which can end in the middle of a value (`near "hunter2`),
// and that fragment still has to be redacted. Dollar quoting (`$$...$$`) is a
// PostgreSQL feature that DuckDB accepts but this scanner deliberately does
// not understand.
const STRING_LITERAL = /'(?:''|[^'])*(?:'|$)/g

/**
 * Makes SQL safe to put in a log line: string literals are replaced with
 * {@link REDACTED_LITERAL} and the text is truncated.
 *
 * **Details**
 *
 * The scanner understands SQL's doubled-quote escape (`'it''s'`); it does not
 * attempt to parse dollar-quoted strings or dialect-specific escapes. Error
 * classification uses it for the summary carried by `SqlError.message`, while
 * the unredacted message stays on the cause for debugging.
 *
 * @internal
 * @since 4.0.0
 */
export const sanitizeSql = (sql: string, maxLength = 200): string => {
  const redacted = sql.replace(STRING_LITERAL, REDACTED_LITERAL)
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength)}...`
}

/**
 * Position block attached to a DuckDB error message.
 *
 * @internal
 * @since 4.0.0
 */
export interface ErrorMessageLocation {
  readonly line: number
  readonly sql: string
  readonly caret: string
}

/**
 * Structured view of a DuckDB error message.
 *
 * @internal
 * @since 4.0.0
 */
export interface ErrorMessage {
  /** DuckDB category without the trailing ` Error`, such as `Binder`. */
  readonly category: string
  /** Message body with the category prefix and position block removed. */
  readonly detail: string
  /** The exact `Error.message` DuckDB produced. */
  readonly rawMessage: string
  /** `LINE n:` position block, when the engine attached one. */
  readonly location: ErrorMessageLocation | undefined
}

const LOCATION_PATTERN = /\n+[ \t]*LINE (?<line>\d+): (?<sql>[^\n]*)\n[ \t]*(?<caret>\^+)/
// Some driver paths prepend context, for example
// `Failed to extract statements: Parser Error: ...`, so the prefix is found
// anywhere in the message rather than anchored at the start.
const PREFIX_PATTERN = /(?<category>[A-Za-z][A-Za-z ]*?) Error: (?<detail>[\s\S]*)$/

/**
 * Parses a DuckDB error message into its category, detail and position block.
 *
 * **Example** (Parsing a parser error)
 *
 * ```ts
 * parseMessage(`Parser Error: syntax error at or near "SELEC"\n\nLINE 1: SELEC 1\n        ^^^^^`)
 * // { category: "Parser", detail: `syntax error at or near "SELEC"`, ... }
 * ```
 *
 * @internal
 * @since 4.0.0
 */
export const parseMessage = (message: string): ErrorMessage => {
  const locationMatch = LOCATION_PATTERN.exec(message)
  const head = locationMatch === null ? message : message.slice(0, locationMatch.index)
  const prefix = PREFIX_PATTERN.exec(head)?.groups
  const category = prefix?.["category"]?.trim() ?? ""
  const detail = (prefix?.["detail"] ?? head).trim()
  const location = locationMatch?.groups === undefined
    ? undefined
    : {
      line: Number(locationMatch.groups["line"]),
      sql: locationMatch.groups["sql"],
      caret: locationMatch.groups["caret"]
    }
  return { category: category.length === 0 ? "Unknown" : category, detail, rawMessage: message, location }
}
