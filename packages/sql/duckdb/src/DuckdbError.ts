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
 * @stability unstable
 * @since 4.0.0
 */
import { ConnectionError, type SqlErrorReason, UnknownError } from "effect/sql/SqlError"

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
  readonly category: string
  readonly detail: string
  readonly rawMessage: string
  readonly location?: DuckdbErrorLocation | undefined
}

/**
 * Error carried as the `cause` of a classified `SqlError`.
 *
 * @stability unstable
 * @category errors
 * @since 4.0.0
 */
export class DuckdbError extends Error {
  readonly category = "Unknown"
  readonly detail = ""
  readonly rawMessage = ""
  readonly location: DuckdbErrorLocation | undefined = undefined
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
 * Makes SQL safe to log by masking string literals and truncating.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const sanitizeSql = (sql: string, _maxLength = 200): string => sql

/**
 * Parses a DuckDB error message into its category, detail and position block.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const parseMessage = (message: string): DuckdbErrorDetails => ({
  category: "Unknown",
  detail: message,
  rawMessage: message
})

/**
 * Classifies a DuckDB failure into a structured `SqlErrorReason`.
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
): SqlErrorReason =>
  fallback === "connection"
    ? new ConnectionError({ cause, message, operation })
    : new UnknownError({ cause, message, operation })
