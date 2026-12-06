/**
 * The `DuckdbAppender` implementation handed to `client.withAppender`.
 *
 * **Details**
 *
 * Wraps one native `@duckdb/node-api` appender, encodes every row against the
 * table's column types before touching the driver buffer, and reports buffered
 * rows and lost rows on failure. A row that cannot be encoded leaves the rows
 * already buffered intact; a failure inside the driver discards the buffer and
 * says how many rows were lost.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { type DuckdbAppender, DuckdbAppenderError } from "../DuckdbAppender.ts"
import { encodeValue } from "../DuckdbTypeCodec.ts"
import { errorMessage, isOpenResult, mapAppendFailure } from "./appenderFailure.ts"

/**
 * Creates the wrapper around a native appender.
 *
 * @internal
 * @since 4.0.0
 */
export class WrappedAppender implements DuckdbAppender {
  readonly raw: Duckdb.DuckDBAppender
  readonly table: string
  readonly columnTypes: ReadonlyArray<Duckdb.DuckDBType>
  private pending = 0
  private closed = false

  constructor(raw: Duckdb.DuckDBAppender, table: string) {
    this.raw = raw
    this.table = table
    this.columnTypes = Array.from({ length: raw.columnCount }, (_, index) => raw.columnType(index))
  }

  get columnCount(): number {
    return this.columnTypes.length
  }

  pendingRows(): number {
    return this.pending
  }

  private get closedError(): DuckdbAppenderError {
    return new DuckdbAppenderError({
      message: `DuckdbClient: appender for "${this.table}" is already closed`,
      reason: "Closed",
      table: this.table,
      pendingRows: 0,
      rowsLost: false,
      cause: undefined
    })
  }

  private discard(): void {
    try {
      this.raw.clear()
    } catch {
      // `clear` only resets the in-process buffer. If the connection is gone
      // there is nothing left to save, and the caller still receives the
      // original error with the row count.
    }
    this.pending = 0
  }

  readonly append = (row: ReadonlyArray<unknown>): Effect.Effect<void, DuckdbAppenderError> =>
    this.closed
      ? Effect.fail(this.closedError)
      : Effect.suspend(() => {
        if (row.length !== this.columnCount) {
          return Effect.fail(
            new DuckdbAppenderError({
              message: `DuckdbClient: "${this.table}" has ${this.columnCount} columns but the row has ` +
                `${row.length} values`,
              reason: "ColumnCount",
              table: this.table,
              pendingRows: this.pending,
              rowsLost: false,
              cause: undefined
            })
          )
        }

        // Encode the whole row before touching the driver buffer. A bad value
        // then leaves rows that were already buffered intact.
        let encoded: ReadonlyArray<Duckdb.DuckDBValue>
        try {
          encoded = row.map((value, index) => value === undefined ? null : encodeValue(value, this.columnTypes[index]))
        } catch (cause) {
          return Effect.fail(
            new DuckdbAppenderError({
              message: `DuckdbClient: cannot encode a row for "${this.table}": ${errorMessage(cause)}`,
              reason: "InvalidValue",
              table: this.table,
              pendingRows: this.pending,
              rowsLost: false,
              cause
            })
          )
        }

        try {
          for (let index = 0; index < encoded.length; index++) {
            const value = row[index]
            if (value === undefined) {
              this.raw.appendDefault()
            } else {
              this.raw.appendValue(encoded[index], this.columnTypes[index])
            }
          }
          this.raw.endRow()
          this.pending += 1
          return Effect.void
        } catch (cause) {
          const pendingRows = this.pending
          this.discard()
          return Effect.fail(mapAppendFailure(this.table, pendingRows, cause))
        }
      })

  readonly appendAll = (rows: Iterable<ReadonlyArray<unknown>>): Effect.Effect<number, DuckdbAppenderError> => {
    const batch = Array.from(rows)
    return Effect.forEach(batch, (row) => this.append(row), { discard: true }).pipe(
      Effect.as(batch.length)
    )
  }

  readonly flush: Effect.Effect<number, DuckdbAppenderError> = Effect.suspend<number, DuckdbAppenderError, never>(
    () => {
      if (this.closed) return Effect.fail(this.closedError)
      if (this.pending === 0) return Effect.succeed(0)
      try {
        this.raw.flushSync()
        const flushed = this.pending
        this.pending = 0
        return Effect.succeed(flushed)
      } catch (cause) {
        const pendingRows = this.pending
        this.discard()
        const message = errorMessage(cause)
        const openResult = isOpenResult(cause)
        return Effect.fail(
          new DuckdbAppenderError({
            message: openResult
              ? `DuckdbClient: cannot flush "${this.table}" because the connection has an unread streaming ` +
                `result; ${pendingRows} buffered row(s) were discarded`
              : `DuckdbClient: failed to flush "${this.table}"; ${pendingRows} buffered row(s) were discarded: ${message}`,
            reason: openResult ? "OpenResult" : "FlushFailed",
            table: this.table,
            pendingRows,
            rowsLost: true,
            cause
          })
        )
      }
    }
  )

  readonly clear: Effect.Effect<void, DuckdbAppenderError> = Effect.suspend<void, DuckdbAppenderError, never>(() => {
    if (this.closed) return Effect.fail(this.closedError)
    this.discard()
    return Effect.void
  })

  readonly close: Effect.Effect<void, DuckdbAppenderError> = Effect.suspend<void, DuckdbAppenderError, never>(() => {
    if (this.closed) return Effect.void
    const pendingRows = this.pending
    this.closed = true
    try {
      this.raw.closeSync()
      this.pending = 0
      return Effect.void
    } catch (cause) {
      this.pending = 0
      return Effect.fail(
        new DuckdbAppenderError({
          message: `DuckdbClient: failed to close "${this.table}"; ${pendingRows} buffered row(s) may have ` +
            `been lost: ${errorMessage(cause)}`,
          reason: "CloseFailed",
          table: this.table,
          pendingRows,
          rowsLost: pendingRows > 0,
          cause
        })
      )
    }
  })

  readonly release: Effect.Effect<void> = this.close.pipe(Effect.ignore)
}
