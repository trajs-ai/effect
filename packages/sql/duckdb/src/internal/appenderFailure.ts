/**
 * Failure mapping for the DuckDB Appender wrapper.
 *
 * **Details**
 *
 * Every appender failure carries the table, the number of rows buffered when it
 * happened and whether they were discarded. The unread-streaming-result case is
 * separate from a generic append failure because the caller can act on it:
 * drain the result first. Kept apart from the wrapper so both creation and
 * buffered writes share one message shape.
 *
 * @internal
 * @since 4.0.0
 */
import { DuckdbAppenderError } from "../DuckdbAppender.ts"

const OPEN_RESULT = /connection has an open result/i

/**
 * Reads a message out of an unknown rejection.
 *
 * @internal
 * @since 4.0.0
 */
export const errorMessage = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

/**
 * Maps a failure to create an appender on `table`.
 *
 * @internal
 * @since 4.0.0
 */
export const createAppenderError = (table: string, cause: unknown): DuckdbAppenderError =>
  new DuckdbAppenderError({
    message: `DuckdbClient: failed to create an appender for "${table}": ${errorMessage(cause)}`,
    reason: "CreateFailed",
    table,
    pendingRows: 0,
    rowsLost: false,
    cause
  })

/**
 * Maps a failure while buffering or flushing rows.
 *
 * @internal
 * @since 4.0.0
 */
export const mapAppendFailure = (
  table: string,
  pendingRows: number,
  cause: unknown
): DuckdbAppenderError => {
  const message = errorMessage(cause)
  if (OPEN_RESULT.test(message)) {
    return new DuckdbAppenderError({
      message: `DuckdbClient: cannot append to "${table}" because the connection has an unread streaming ` +
        "result. Drain, close, or destroy the result before creating the appender.",
      reason: "OpenResult",
      table,
      pendingRows,
      rowsLost: pendingRows > 0,
      cause
    })
  }
  return new DuckdbAppenderError({
    message: `DuckdbClient: failed to append to "${table}": ${message}`,
    reason: "AppendFailed",
    table,
    pendingRows,
    rowsLost: pendingRows > 0,
    cause
  })
}

/**
 * Whether a failure is the unread streaming result case.
 *
 * @internal
 * @since 4.0.0
 */
export const isOpenResult = (cause: unknown): boolean => OPEN_RESULT.test(errorMessage(cause))
