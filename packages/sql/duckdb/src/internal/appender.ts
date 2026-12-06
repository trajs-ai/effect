/**
 * Connection and span handling for `client.withAppender`.
 *
 * **Details**
 *
 * `withClientAppender` is the implementation behind `client.withAppender`: it
 * leases a connection from the client's strategy (or reuses the transaction's
 * own connection), creates the wrapped appender through
 * {@link makeAppender}, and records a `duckdb.appender` span. The wrapper
 * itself lives in `wrappedAppender.ts`.
 *
 * Creating an appender on a connection the client did not lease would bypass
 * the strategy, the span and the transaction, so no raw-connection entry point
 * is exposed: the only supported way to append rows is
 * `client.withAppender(table, f)`.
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
import { SqlError, UnknownError } from "effect/sql/SqlError"
import type { DuckdbAppender, DuckdbAppenderError } from "../DuckdbAppender.ts"
import { createAppenderError } from "./appenderFailure.ts"
import type { DuckdbConnection } from "./connection.ts"
import { WrappedAppender } from "./wrappedAppender.ts"

/**
 * Creates an appender on a raw driver connection; it is closed when the scope
 * ends.
 *
 * @internal
 * @since 4.0.0
 */
export const makeAppender = (
  connection: Duckdb.DuckDBConnection,
  table: string
): Effect.Effect<DuckdbAppender, DuckdbAppenderError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => connection.createAppender(table),
      catch: (cause) => createAppenderError(table, cause)
    }).pipe(Effect.map((raw) => new WrappedAppender(raw, table))),
    (appender) => appender.release
  )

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
