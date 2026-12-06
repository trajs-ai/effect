/**
 * Connection leasing strategies for DuckDB clients. DuckDB serializes writers
 * per file, and a streaming result keeps its connection busy until it is
 * drained, so the default strategy is one serialized connection; a pool only
 * helps read-heavy workloads.
 *
 * @stability unstable
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import * as Pool from "effect/Pool"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Client from "effect/sql/SqlClient"
import type { Acquirer, Borrower, Connection } from "effect/sql/SqlConnection"
import { ConnectionError, SqlError, UnknownError } from "effect/sql/SqlError"
import { makeConnection } from "./internal/connection.ts"
import type { DuckdbConnection } from "./internal/connection.ts"
import type { DuckdbResultRepresentation } from "./internal/representations.ts"

/**
 * The connection leasing and transaction-recovery facilities a client needs,
 * produced from one `DuckDBInstance`.
 *
 * @internal
 */
interface DuckdbConnectionProvider {
  readonly acquirer: Acquirer
  readonly borrower: Borrower
  /**
   * Acquirer used to start a top-level transaction; defaults to `acquirer`.
   */
  readonly transactionAcquirer?: Acquirer | undefined
  /**
   * Recovery run on the transaction's connection when `COMMIT` fails: it rolls
   * the connection back, and any failure invalidates it.
   */
  readonly onCommitFailure?: ((connection: Connection) => Effect.Effect<void, SqlError>) | undefined
}

/**
 * Creates the connection provider for a client. A strategy owns every
 * connection it opens and must close them when its scope ends.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbConnectionStrategy = (
  instance: Duckdb.DuckDBInstance,
  options?: DuckdbConnectionStrategyOptions
) => Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope>

/**
 * Options a connection strategy honors when it opens its connections.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbConnectionStrategyOptions {
  /**
   * Row representation read by the connections this strategy opens (default:
   * `"js"`).
   */
  readonly resultRepresentation?: "js" | "json" | "raw" | undefined
}

/**
 * The core acquirer reused by {@link serializedConnections} describes a
 * connection it had to poison as a "SQLite" connection. DuckDB users must not
 * see another driver's brand, so the failure is re-labelled with a DuckDB
 * message and the core cause is preserved.
 */
const CORE_POISON_MESSAGE = "SQLite connection cannot be reused after failed COMMIT cleanup"

const relabelPoison = (error: SqlError): SqlError => {
  const reason = error.reason
  if (reason._tag !== "ConnectionError" || reason.message === undefined) {
    return error
  }
  if (!reason.message.includes(CORE_POISON_MESSAGE)) {
    return error
  }
  return new SqlError({
    reason: new ConnectionError({
      message: "DuckdbClient: the connection cannot be reused after a failed COMMIT cleanup",
      operation: reason.operation,
      cause: reason.cause
    })
  })
}

/**
 * Whether a failed statement is DuckDB's answer for "there was no transaction
 * to end". `rollback` is the only transaction-state probe the engine offers, so
 * the cleanup runs it and accepts this result.
 */
const isNoTransactionActive = (error: SqlError): boolean => {
  const cause = error.reason.cause
  const message = typeof cause === "string"
    ? cause
    : cause instanceof Error
    ? cause.message
    : ""
  return /no transaction is active/i.test(message)
}

const rollback = (connection: Connection): Effect.Effect<void, SqlError> =>
  connection.executeUnprepared("rollback", [], undefined).pipe(
    Effect.asVoid,
    Effect.catchIf(isNoTransactionActive, () => Effect.void)
  )

/**
 * Connection strategy that opens one connection and serializes every statement,
 * transaction and reserved connection through it. The connection is a session: a
 * raw `BEGIN` is the caller's to close and later statements continue it, so
 * transactions that need automatic cleanup go through `withTransaction`.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const serializedConnections: DuckdbConnectionStrategy = (
  instance,
  options
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const connection = yield* makeConnection(instance, options?.resultRepresentation ?? "js")
    const acquirers = Client.makeSqliteAcquirers({
      connection: Effect.succeed(connection),
      semaphore: Semaphore.makeUnsafe(1)
    })

    return identity<DuckdbConnectionProvider>({
      acquirer: acquirers.acquirer.pipe(Effect.mapError(relabelPoison)),
      borrower: (f) =>
        acquirers.borrower(f).pipe(
          Effect.mapError((error) => error instanceof SqlError ? relabelPoison(error) : error)
        ),
      transactionAcquirer: acquirers.transactionAcquirer.pipe(Effect.mapError(relabelPoison)),
      onCommitFailure: (connection) => acquirers.onCommitFailure(connection).pipe(Effect.mapError(relabelPoison))
    })
  })

/**
 * Connection strategy that opens up to `size` connections and leases one per
 * statement; a transaction holds its connection for its whole duration. Idle
 * connections are reclaimed after 60 seconds of use.
 *
 * **Details**
 *
 * Each lease rolls the connection back first and accepts "no transaction is
 * active", so a transaction left open by an earlier borrower cannot leak into
 * the next one. A pool only helps read-heavy workloads, because DuckDB still
 * serializes writes per file. An invalid `size` fails with a non-retryable
 * `SqlError` on the effect's error channel.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const pooledConnections = (size: number): DuckdbConnectionStrategy =>
  Number.isInteger(size) && size >= 1
    ? (instance, options) => makeConnectionPool(instance, size, options?.resultRepresentation ?? "js")
    : () =>
      Effect.fail(
        new SqlError({
          reason: new UnknownError({
            message: `DuckdbClient: pool size must be a positive integer, received ${size}`,
            operation: "connect",
            cause: undefined
          })
        })
      )

const makeConnectionPool = (
  instance: Duckdb.DuckDBInstance,
  size: number,
  representation: DuckdbResultRepresentation
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const pool = yield* Pool.makeWithTTL({
      acquire: makeConnection(instance, representation),
      min: 0,
      max: size,
      concurrency: 1,
      timeToLive: Duration.seconds(60),
      timeToLiveStrategy: "usage"
    })

    // Rolls a leased connection back before the next borrower sees it: a
    // transaction opened by an earlier statement cannot be continued through a
    // different lease, so it must not be inherited.
    const reset = (connection: DuckdbConnection) => rollback(connection).pipe(Effect.as(connection))

    return identity<DuckdbConnectionProvider>({
      acquirer: Effect.flatMap(Pool.get(pool), reset),
      borrower: (f) => Pool.use(pool, (connection) => Effect.flatMap(reset(connection), f)),
      onCommitFailure: (connection) =>
        rollback(connection).pipe(
          // The pool only ever holds connections this strategy opened.
          Effect.tapError(() => Pool.invalidate(pool, connection as DuckdbConnection))
        )
    })
  })
