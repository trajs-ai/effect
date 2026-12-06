/**
 * The appender contract for DuckDB bulk writes. Use `client.withAppender` to
 * obtain one. Rows are positional: index `i` is column `i`, `undefined` appends
 * the column default and `null` appends `NULL`.
 *
 * **Details**
 *
 * An unread streaming result on the same connection makes appends fail with
 * reason `"OpenResult"`, and a failed flush discards the buffer and reports the
 * loss through `rowsLost`.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Data from "effect/Data"
import type * as Effect from "effect/Effect"

/**
 * Why an appender operation failed.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
type DuckdbAppenderErrorReason =
  | "CreateFailed"
  | "AppendFailed"
  | "FlushFailed"
  | "CloseFailed"
  | "OpenResult"
  | "ColumnCount"
  | "InvalidValue"
  | "Closed"

/**
 * Failure raised by the appender. `pendingRows` is the number of rows buffered
 * when the failure happened and `rowsLost` reports whether they were discarded.
 *
 * @stability unstable
 * @category errors
 * @since 4.0.0
 */
export class DuckdbAppenderError extends Data.TaggedError("DuckdbAppenderError")<{
  readonly message: string
  readonly reason: DuckdbAppenderErrorReason
  readonly table: string
  readonly pendingRows: number
  readonly rowsLost: boolean
  readonly cause: unknown
}> {}

/**
 * A row is positional: the value at index `i` is appended to column `i`.
 * `undefined` appends the column default.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
type DuckdbAppenderRow = ReadonlyArray<unknown>

/**
 * The wrapped appender handed to `client.withAppender`. It never escapes the
 * callback, and holding it afterwards only yields a `DuckdbAppenderError` with
 * reason `"Closed"`; `raw` and `columnTypes` are the native
 * `@duckdb/node-api` handles for features the wrapper does not expose.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbAppender {
  readonly table: string
  readonly raw: Duckdb.DuckDBAppender
  readonly columnCount: number
  readonly columnTypes: ReadonlyArray<Duckdb.DuckDBType>
  /** Rows buffered since the last successful flush. */
  readonly pendingRows: () => number
  readonly append: (row: DuckdbAppenderRow) => Effect.Effect<void, DuckdbAppenderError>
  readonly appendAll: (rows: Iterable<DuckdbAppenderRow>) => Effect.Effect<number, DuckdbAppenderError>
  /** Commits buffered rows and returns how many were flushed. */
  readonly flush: Effect.Effect<number, DuckdbAppenderError>
  /** Discards buffered rows. */
  readonly clear: Effect.Effect<void, DuckdbAppenderError>
  /** Flushes and closes. Calling it again is a no-op. */
  readonly close: Effect.Effect<void, DuckdbAppenderError>
}
