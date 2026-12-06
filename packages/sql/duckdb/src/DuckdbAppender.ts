/**
 * The row contract for the DuckDB Appender bulk-write API.
 *
 * **Details**
 *
 * The Appender writes rows into a per-table buffer and commits them on
 * `flush`, which is the fastest way to append large batches. Rows are
 * positional: index `i` is column `i`, `undefined` appends the column default
 * and `null` appends `NULL`.
 *
 * The supported entry point is `client.withAppender(table, f)`: the client
 * leases a connection from its `connectionStrategy`, opens a span, and closes
 * the appender at the end of the scope, so an append inside
 * `client.withTransaction` is part of that transaction. The wrapper itself is
 * internal; this module publishes only the appender it hands to `f` and the
 * failure it raises.
 *
 * Two constraints drive the design:
 *
 * - An unread streaming result blocks appends on the same connection. The
 *   wrapper reports that as {@link DuckdbAppenderError} with reason
 *   `"OpenResult"` instead of a generic driver error.
 * - A failed flush can drop every row buffered since the last successful
 *   flush. On a flush failure the wrapper discards the buffer and reports the
 *   number of rows in `pendingRows` with `rowsLost: true`, so the loss is never
 *   silent.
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
 * when the failure happened and `rowsLost` states whether the wrapper had to
 * discard them.
 *
 * **Details**
 *
 * `reason` separates the cases a caller can act on: an unread streaming result
 * (`"OpenResult"`), a row with the wrong arity (`"ColumnCount"`), a value the
 * column type rejects (`"InvalidValue"`) and a write that had to drop buffered
 * rows (`rowsLost`). The message keeps the table name and the engine's text.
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
 * The wrapped appender handed to `client.withAppender`.
 *
 * **When to use**
 *
 * Use when you bulk-write rows: `client.withAppender` hands you one. It never
 * escapes the callback, and holding it afterwards only yields
 * `DuckdbAppenderError` with reason `"Closed"`.
 *
 * **Details**
 *
 * Every method is an `Effect` with `DuckdbAppenderError` on the error channel.
 * `append` buffers one row, `appendAll` buffers a batch and returns how many
 * rows it accepted, `flush` commits the buffer, `clear` discards it and
 * `close` flushes and closes. `pendingRows()` reports the buffered count.
 *
 * `raw` and `columnTypes` are the native `@duckdb/node-api` handles, for
 * driver features the wrapper does not expose.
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
