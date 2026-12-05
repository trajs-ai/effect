/**
 * Error classification for `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * DuckDB 2.0.1 raises plain `Error` objects: `errorType`, `code` and `errno`
 * are undefined and the only reliable signal is the `<Category> Error:`
 * prefix plus the `LINE n:` position block in `message`. This module parses
 * that text once, keeps the raw message on the cause, and maps the category to
 * a structured `SqlErrorReason` with the retry semantics stored in the reason.
 *
 * The mapping is intentionally conservative:
 *
 * - syntax, binding, catalog, constraint and permission failures are never
 *   retryable;
 * - connection, lock-conflict and transaction-conflict failures are retryable
 *   because the reason type is (`ConnectionError`, `LockTimeoutError`,
 *   `SerializationError`);
 * - authentication failures (`Invalid Input Error: Authentication failed`,
 *   a missing Quack token) map to `AuthenticationError`;
 * - categories that `SqlErrorReason` has no dedicated reason for (transaction
 *   aborted, out of memory, `Resource In Use`, `INTERRUPT`, `Not Implemented`,
 *   `Internal`, conversion and the remaining invalid-input cases) map to
 *   `UnknownError`, which is not retryable, while the cause keeps the original
 *   category and message.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Data from "effect/Data"
import {
  AuthenticationError,
  AuthorizationError,
  ConnectionError,
  ConstraintError,
  LockTimeoutError,
  SerializationError,
  type SqlErrorReason,
  SqlSyntaxError,
  UniqueViolation,
  UnknownError
} from "effect/sql/SqlError"

/**
 * Position block attached to a DuckDB error message.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbErrorLocation {
  readonly line: number
  readonly sql: string
  readonly caret: string
}

/**
 * Structured view of a DuckDB error message.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbErrorDetails {
  /** DuckDB category without the trailing ` Error`, such as `Binder`. */
  readonly category: string
  /** Message body with the category prefix and position block removed. */
  readonly detail: string
  /** The exact `Error.message` DuckDB produced. */
  readonly rawMessage: string
  /** `LINE n:` position block, when the engine attached one. */
  readonly location?: DuckdbErrorLocation | undefined
}

/**
 * Replacement text for a redacted SQL string literal.
 *
 * @stability unstable
 * @category constants
 * @since 4.0.0
 */
export const REDACTED_LITERAL = "'?'"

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
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const sanitizeSql = (sql: string, maxLength = 200): string => {
  let redacted = ""
  let index = 0
  while (index < sql.length) {
    if (sql[index] !== "'") {
      redacted += sql[index]
      index++
      continue
    }
    // Skip the literal, honoring SQL's doubled-quote escape.
    redacted += REDACTED_LITERAL
    index++
    while (index < sql.length) {
      if (sql[index] === "'") {
        if (sql[index + 1] === "'") {
          index += 2
          continue
        }
        index++
        break
      }
      index++
    }
  }
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength)}...`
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
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const parseMessage = (message: string): DuckdbErrorDetails => {
  const locationMatch = LOCATION_PATTERN.exec(message)
  const head = locationMatch === null ? message : message.slice(0, locationMatch.index)
  const prefix = PREFIX_PATTERN.exec(head)
  const category = prefix === null ? "Unknown" : prefix.groups!["category"].trim()
  const detail = (prefix === null ? head : prefix.groups!["detail"]).trim()
  const location = locationMatch === null
    ? undefined
    : {
      line: Number(locationMatch.groups!["line"]),
      sql: locationMatch.groups!["sql"],
      caret: locationMatch.groups!["caret"]
    }
  return { category: category.length === 0 ? "Unknown" : category, detail, rawMessage: message, location }
}

/**
 * Error carried as the `cause` of a classified `SqlError`.
 *
 * **Details**
 *
 * `message` is the original DuckDB message, so the standard cause-printing
 * helpers keep working. The parsed `category`, `detail` and `location` are
 * exposed as fields for tests and for callers that branch on the DuckDB
 * category without re-parsing text.
 *
 * This is a `Data.TaggedError` like `DuckdbCodecError`, so it matches the
 * Effect error style and can be caught by tag. It is still only ever used as
 * the `cause` of a `SqlError`; it never enters an effect's error channel on its
 * own, so the `name` / `message` / stack printing of a cause is unchanged.
 *
 * @stability unstable
 * @category errors
 * @since 4.0.0
 */
export class DuckdbError extends Data.TaggedError("DuckdbError")<{
  readonly message: string
  readonly category: string
  readonly detail: string
  readonly rawMessage: string
  readonly location: DuckdbErrorLocation | undefined
  readonly original: unknown
}> {
  constructor(details: DuckdbErrorDetails, original: unknown) {
    super({ ...details, location: details.location, original, message: details.rawMessage })
  }
}

const messageOf = (cause: unknown): string => {
  if (cause instanceof Error) {
    return cause.message
  }
  if (typeof cause === "string") {
    return cause
  }
  if (typeof cause === "object" && cause !== null && "message" in cause) {
    const message = (cause as { readonly message?: unknown }).message
    if (typeof message === "string") {
      return message
    }
  }
  return String(cause)
}

const isAuthenticationFailure = (detail: string): boolean =>
  /authentication failed|could not find a .*authentication token|invalid (?:user|password|token|credential)|not authorized/i
    .test(
      detail
    )
const isReadOnlyViolation = (detail: string): boolean => /read[- ]only/i.test(detail)
const isLockConflict = (detail: string): boolean => /conflicting lock is held/i.test(detail)
const isDuplicateKey = (detail: string): boolean => /duplicate key/i.test(detail)
const isWriteConflict = (detail: string): boolean => /conflict/i.test(detail)

/**
 * Extracts the violated constraint name from a duplicate-key detail.
 *
 * DuckDB 2.0.1 does not name the constraint in the message it raises
 * (`Duplicate key "id: 1" violates primary key constraint.`), so `"unknown"`
 * is the normal result; the pattern still picks up a name if a driver version
 * starts including the quoted identifier.
 */
const constraintName = (detail: string): string => {
  const match = /violates (?:primary key|unique) constraint[^"]*"([^"]+)"/i.exec(detail)
  return match?.[1]?.trim() || "unknown"
}

const summarize = (details: DuckdbErrorDetails, maxLength: number): string => {
  const location = details.location === undefined
    ? ""
    : ` [LINE ${details.location.line}: ${sanitizeSql(details.location.sql, 80)}]`
  const summary = `${details.category} Error: ${sanitizeSql(details.detail, maxLength)}${location}`
  return summary.length <= maxLength ? summary : `${summary.slice(0, maxLength)}...`
}

const reasonFor = (
  details: DuckdbErrorDetails,
  props: { readonly cause: unknown; readonly message: string; readonly operation: string },
  fallback: "connection" | "unknown"
): SqlErrorReason => {
  switch (details.category) {
    case "Parser":
    case "Binder":
    case "Catalog":
      return new SqlSyntaxError(props)
    case "Constraint":
      // A duplicate key is a unique violation; NOT NULL, CHECK and the other
      // constraint kinds stay a plain ConstraintError.
      return isDuplicateKey(details.detail)
        ? new UniqueViolation({ ...props, constraint: constraintName(details.detail) })
        : new ConstraintError(props)
    case "Permission":
      return new AuthorizationError(props)
    case "Invalid Input":
      // 2.0.1 reports a failed Quack login and a write on a read-only database
      // as Invalid Input, so both behaviors have to be read from the detail.
      if (isAuthenticationFailure(details.detail)) {
        return new AuthenticationError(props)
      }
      return isReadOnlyViolation(details.detail) ? new AuthorizationError(props) : new UnknownError(props)
    case "TransactionContext":
      // A duplicate key that only surfaces at COMMIT is still a unique
      // violation, not a conflict worth retrying.
      if (isDuplicateKey(details.detail)) {
        return new UniqueViolation({ ...props, constraint: constraintName(details.detail) })
      }
      return isWriteConflict(details.detail) ? new SerializationError(props) : new UnknownError(props)
    case "IO":
      return isLockConflict(details.detail) ? new LockTimeoutError(props) : new ConnectionError(props)
    case "HTTP":
      return new ConnectionError(props)
    default:
      return fallback === "connection" ? new ConnectionError(props) : new UnknownError(props)
  }
}

/**
 * Classifies a DuckDB failure into a structured `SqlErrorReason`.
 *
 * **Details**
 *
 * `cause` may be the raw driver rejection or an already wrapped
 * {@link DuckdbError}. `message` is the operation context added by the client.
 * `fallback` selects the reason for an unrecognized category: `"connection"`
 * is used while opening a database or connection, `"unknown"` while executing
 * a statement.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const classifyError = (
  cause: unknown,
  message: string,
  operation: string,
  fallback: "connection" | "unknown" = "unknown"
): SqlErrorReason => {
  if (cause instanceof DuckdbError) {
    return reasonFor(cause, { cause, message: `${message}: ${summarize(cause, 240)}`, operation }, fallback)
  }
  const details = parseMessage(messageOf(cause))
  const structured = new DuckdbError(details, cause)
  return reasonFor(
    details,
    { cause: structured, message: `${message}: ${summarize(details, 240)}`, operation },
    fallback
  )
}
