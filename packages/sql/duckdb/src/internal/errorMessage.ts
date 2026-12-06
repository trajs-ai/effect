/** @internal */
export const REDACTED_LITERAL = "'?'"

// SQL quotes a string literal with single quotes and escapes an embedded quote
// by doubling it (`'it''s'`), so the body is any run of non-quote characters
// and doubled pairs. The closing quote may be missing: DuckDB echoes the
// failing fragment, which can end in the middle of a value (`near "hunter2`),
// and that fragment still has to be redacted. Dollar quoting (`$$...$$`) is a
// PostgreSQL feature that DuckDB accepts but this scanner deliberately does
// not understand.
const STRING_LITERAL = /'(?:''|[^'])*(?:'|$)/g

/** @internal */
export const sanitizeSql = (sql: string, maxLength = 200): string => {
  const redacted = sql.replace(STRING_LITERAL, REDACTED_LITERAL)
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength)}...`
}

/** @internal */
export interface ErrorMessageLocation {
  readonly line: number
  readonly sql: string
  readonly caret: string
}

/** @internal */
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

/** @internal */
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
