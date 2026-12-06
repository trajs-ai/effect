/**
 * Classification of DuckDB failures into `SqlErrorReason`.
 *
 * **Details**
 *
 * `@duckdb/node-api` 2.0.1 gives no `code` / `errorType`, so a failure is only
 * the engine's `<Category> Error:` message (see `errorMessage.ts`). This module
 * maps that message to a structured reason and keeps the original text on a
 * tagged cause. Both the mapping and the cause are internal: the public error
 * surface of the package is `SqlError` / `SqlErrorReason` from
 * `effect/sql/SqlError`.
 *
 * Every rule names the message it was verified against. A detail that merely
 * mentions a word ("conflict", "retry") is not enough to select a reason,
 * because a wrong retryable reason makes callers retry a permanent failure
 * forever.
 *
 * @internal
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
import { type ErrorMessage, parseMessage, sanitizeSql } from "./errorMessage.ts"

/**
 * Error carried as the `cause` of a classified `SqlError`.
 *
 * **Details**
 *
 * `message` is the original DuckDB message, so the standard cause-printing
 * helpers keep working. The parsed `category`, `detail` and `location` are
 * fields for callers that need to branch on the DuckDB category without
 * re-parsing text. This is a `Data.TaggedError`, so the cause keeps the Effect
 * error style, but it never enters an effect's error channel on its own.
 *
 * @internal
 * @since 4.0.0
 */
export class DuckdbError extends Data.TaggedError("DuckdbError")<{
  readonly message: string
  readonly category: string
  readonly detail: string
  readonly rawMessage: string
  readonly location: ErrorMessage["location"]
  readonly original: unknown
}> {
  constructor(details: ErrorMessage, original: unknown) {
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

// `Invalid Input Error: Authentication failed`
// `Invalid Input Error: Could not find a Quack authentication token`
const isAuthenticationFailure = (detail: string): boolean =>
  /authentication failed|could not find a .*authentication token|invalid (?:user|password|token|credential)|not authorized/i
    .test(detail)

// `Invalid Input Error: Cannot execute statement of type "INSERT" on database
// "ro" which is attached in read-only mode!`
const isReadOnlyViolation = (detail: string): boolean => /read[- ]only/i.test(detail)

// `IO Error: Could not set lock on file "test.duckdb": Conflicting lock is
// held in another process`
const isLockConflict = (detail: string): boolean => /conflicting lock is held/i.test(detail)

// `Constraint Error: Duplicate key "id: 1" violates primary key constraint.`
// `Constraint Error: PRIMARY KEY or UNIQUE constraint violation: duplicate
// key "1"`
// `TransactionContext Error: Failed to commit: PRIMARY KEY or UNIQUE
// constraint violation: duplicate key "1"`
const isDuplicateKey = (detail: string): boolean => /duplicate key/i.test(detail)

// The transaction manager reports a write-write conflict as one of these exact
// messages, and the commit path wraps a failure as `Failed to commit: %s`:
//
// - `TransactionContext Error: Conflict on update!`
// - `TransactionContext Error: Conflict on tuple deletion!`
// - `TransactionContext Error: Failed to commit: Catalog write-write conflict
//   on create with "t"` (also `... on alter with ...`)
//
// This used to be `/conflict/i`, which promoted any TransactionContext detail
// containing the word - a conflicting catalog dependency, for example - to a
// retryable `SerializationError`.
const isWriteConflict = (detail: string): boolean =>
  /^Conflict on (?:update|tuple deletion)!$/i.test(detail) ||
  /Catalog write-write conflict on (?:create|alter) with /i.test(detail)

// `Connection Error: Can't open a connection to same database file with a
// different configuration than existing connections`
//
// Raised by `DuckDBInstance.fromCache` when the live instance for that path was
// opened with different options. No retry can succeed while the configuration
// differs, so it must not keep the retryable `ConnectionError` reason that
// other open failures get.
const isConfigurationConflict = (detail: string): boolean =>
  /same database file with a different configuration than existing connections/i.test(detail)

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

const summarize = (details: ErrorMessage, maxLength: number): string => {
  const location = details.location === undefined
    ? ""
    : ` [LINE ${details.location.line}: ${sanitizeSql(details.location.sql, 80)}]`
  const summary = `${details.category} Error: ${sanitizeSql(details.detail, maxLength)}${location}`
  return summary.length <= maxLength ? summary : `${summary.slice(0, maxLength)}...`
}

const reasonFor = (
  details: ErrorMessage,
  props: { readonly cause: unknown; readonly message: string; readonly operation: string },
  fallback: "connection" | "unknown"
): SqlErrorReason => {
  if (isConfigurationConflict(details.detail)) {
    return new UnknownError(props)
  }
  switch (details.category) {
    // `Parser Error: syntax error at or near "SELEC"`
    // `Binder Error: Referenced column "missing_column" not found in FROM clause!`
    // `Catalog Error: Table with name missing_table does not exist!`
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
    // `Permission Error: Cannot access file`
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
    // `IO Error: No files found that match the pattern "out.csv"` reaches the
    // engine's filesystem and can succeed on a retry; the lock conflict above
    // is the one IO failure with a dedicated reason.
    case "IO":
      return isLockConflict(details.detail) ? new LockTimeoutError(props) : new ConnectionError(props)
    // `HTTP Error: Failed to download extension` - a network failure while
    // DuckDB fetches an extension is transient.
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
 * @internal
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
