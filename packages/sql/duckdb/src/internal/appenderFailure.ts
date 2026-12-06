import { DuckdbAppenderError } from "../DuckdbAppender.ts"

const OPEN_RESULT = /connection has an open result/i

/** @internal */
export const errorMessage = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

/** @internal */
export const createAppenderError = (table: string, cause: unknown): DuckdbAppenderError =>
  new DuckdbAppenderError({
    message: `DuckdbClient: failed to create an appender for "${table}": ${errorMessage(cause)}`,
    reason: "CreateFailed",
    table,
    pendingRows: 0,
    rowsLost: false,
    cause
  })

/** @internal */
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

/** @internal */
export const isOpenResult = (cause: unknown): boolean => OPEN_RESULT.test(errorMessage(cause))
