/**
 * Implementation of the DuckDB Appender wrapper.
 *
 * **Details**
 *
 * `client.withAppender` is the supported entry point; it calls
 * {@link withClientAppender}, which leases the connection from the client's
 * strategy (or reuses the transaction's connection), opens the span and closes
 * the appender when the scope ends. `makeAppender`, `fromInstance` and
 * `withAppender` are raw-connection escape hatches kept for internal callers
 * and tests: they take native `@duckdb/node-api` connections and take no part
 * in the client's transactions, spans or connection strategy.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Client from "effect/sql/SqlClient"
import type { Acquirer, Connection } from "effect/sql/SqlConnection"
import { ConnectionError, SqlError, UnknownError } from "effect/sql/SqlError"
import { type DuckdbAppender, DuckdbAppenderError } from "../DuckdbAppender.ts"
import { encodeValue } from "../DuckdbTypeCodec.ts"
import type { DuckdbConnection } from "./connection.ts"

const OPEN_RESULT = /connection has an open result/i

const errorMessage = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause)

const mapAppendFailure = (
  table: string,
  pendingRows: number,
  cause: unknown
): DuckdbAppenderError => {
  const message = errorMessage(cause)
  if (OPEN_RESULT.test(message)) {
    return new DuckdbAppenderError({
      message: `DuckdbAppender: cannot append to "${table}" because the connection has an unread streaming ` +
        "result. Drain, close, or destroy the result before creating the appender.",
      reason: "OpenResult",
      table,
      pendingRows,
      rowsLost: pendingRows > 0,
      cause
    })
  }
  return new DuckdbAppenderError({
    message: `DuckdbAppender: failed to append to "${table}": ${message}`,
    reason: "AppendFailed",
    table,
    pendingRows,
    rowsLost: pendingRows > 0,
    cause
  })
}

/**
 * Creates an appender on the given raw driver connection. The appender is
 * closed when the scope ends.
 *
 * **Details**
 *
 * Escape hatch: the raw connection is not leased from the client's
 * `connectionStrategy` and has no span of its own, so an append made here is
 * part of a transaction only if the caller already opened one on this
 * connection. Use `client.withAppender(table, f)` for the main path, which
 * manages the lease and the span and works inside `client.withTransaction`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const makeAppender = (
  connection: Duckdb.DuckDBConnection,
  table: string
): Effect.Effect<DuckdbAppender, DuckdbAppenderError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => connection.createAppender(table),
      catch: (cause) =>
        new DuckdbAppenderError({
          message: `DuckdbAppender: failed to create an appender for "${table}": ${errorMessage(cause)}`,
          reason: "CreateFailed",
          table,
          pendingRows: 0,
          rowsLost: false,
          cause
        })
    }).pipe(Effect.map((raw) => new WrappedAppender(raw, table))),
    (appender) => appender.release
  )

/**
 * Opens a dedicated connection from `instance`, creates an appender on it, and
 * closes both when the scope ends.
 *
 * **Details**
 *
 * Escape hatch: the dedicated connection bypasses the client's
 * `connectionStrategy` and tracing, and a transaction opened through the
 * client never reaches it, so rows appended here commit independently of
 * `client.withTransaction`. Use `client.withAppender(table, f)` for the main
 * path.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const fromInstance = (
  instance: Duckdb.DuckDBInstance,
  table: string
): Effect.Effect<DuckdbAppender, DuckdbAppenderError | SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => instance.connect(),
        catch: (cause) =>
          new SqlError({
            reason: new ConnectionError({
              message: "DuckdbAppender: Failed to open a connection",
              operation: "connect",
              cause
            })
          })
      }),
      (connection) => Effect.sync(() => connection.disconnectSync())
    )
    return yield* makeAppender(connection, table)
  })

/**
 * Runs `f` with an appender over a raw driver connection that is closed as
 * soon as `f` returns, fails or is interrupted.
 *
 * **Details**
 *
 * Escape hatch, same as {@link makeAppender}: the connection is the caller's,
 * so neither the client's connection strategy nor its transactions apply. Use
 * `client.withAppender(table, f)` for the main path.
 *
 * The appender never escapes the callback: holding the reference past `f` only
 * yields `DuckdbAppenderError` with reason `"Closed"`.
 *
 * @stability unstable
 * @category combinators
 * @since 4.0.0
 */
export const withAppender = <A, E, R>(
  connection: Duckdb.DuckDBConnection,
  table: string,
  f: (appender: DuckdbAppender) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | DuckdbAppenderError, R> =>
  Effect.scoped(makeAppender(connection, table)).pipe(Effect.flatMap(f))

class WrappedAppender implements DuckdbAppender {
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
      message: `DuckdbAppender: appender for "${this.table}" is already closed`,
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
              message: `DuckdbAppender: "${this.table}" has ${this.columnCount} columns but the row has ` +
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
              message: `DuckdbAppender: cannot encode a row for "${this.table}": ${errorMessage(cause)}`,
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
        return Effect.fail(
          new DuckdbAppenderError({
            message: OPEN_RESULT.test(message)
              ? `DuckdbAppender: cannot flush "${this.table}" because the connection has an unread streaming ` +
                `result; ${pendingRows} buffered row(s) were discarded`
              : `DuckdbAppender: failed to flush "${this.table}"; ${pendingRows} buffered row(s) were discarded: ${message}`,
            reason: OPEN_RESULT.test(message) ? "OpenResult" : "FlushFailed",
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
          message: `DuckdbAppender: failed to close "${this.table}"; ${pendingRows} buffered row(s) may have ` +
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

/**
 * Runs `f` with an appender on the connection the client would use for a
 * statement, creating a `duckdb.appender` span and closing the appender at the
 * end of the scope.
 *
 * **Details**
 *
 * This is the implementation behind `client.withAppender`. Inside a
 * transaction it uses the transaction's own connection, so appended rows are
 * rolled back with it; otherwise it leases one from `acquirer` and returns it
 * when the scope closes. The acquisition happens inside the scope this
 * function owns.
 *
 * @internal
 * @since 4.0.0
 */
export const withClientAppender = <A, E, R>(options: {
  readonly client: Pick<Client.Base, "transactionService">
  readonly acquirer: Acquirer
  readonly spanAttributes: Record<string, unknown>
  readonly table: string
  readonly f: (appender: DuckdbAppender) => Effect.Effect<A, E, R>
}): Effect.Effect<A, E | DuckdbAppenderError | SqlError, R> =>
  Effect.scoped(
    Effect.gen(function*() {
      const connection = yield* appenderConnection(options.client, options.acquirer)
      const appender = yield* makeAppender(connection.raw, options.table)
      return yield* options.f(appender)
    })
  ).pipe(
    Effect.withSpan("duckdb.appender", {
      attributes: { ...options.spanAttributes, "db.collection.name": options.table }
    })
  )

const appenderConnection = (
  client: Pick<Client.Base, "transactionService">,
  acquirer: Acquirer
): Effect.Effect<DuckdbConnection, SqlError, Scope.Scope> =>
  Effect.flatMap(
    Effect.serviceOption(client.transactionService),
    Option.match({
      // Inside a transaction the appender has to share the transaction's
      // connection, or its rows would commit independently of a rollback.
      onSome: (transaction) => Effect.flatMap(Client.activeTransactionConnection(transaction), asDuckdbConnection),
      onNone: () => Effect.flatMap(acquirer, asDuckdbConnection)
    })
  )

const asDuckdbConnection = (connection: Connection): Effect.Effect<DuckdbConnection, SqlError> => {
  const raw = (connection as { readonly raw?: Duckdb.DuckDBConnection }).raw
  return raw === undefined
    ? Effect.fail(
      new SqlError({
        reason: new UnknownError({
          message: "DuckdbClient: withAppender requires a connection opened by the DuckDB driver",
          operation: "withAppender",
          cause: undefined
        })
      })
    )
    : Effect.succeed(connection as DuckdbConnection)
}
