/**
 * Connection leasing for DuckDB clients.
 *
 * **Details**
 *
 * A strategy opens connections from one `DuckDBInstance` and hands them to the
 * generic `SqlClient` as an acquirer (scope-bound) and a borrower
 * (use-and-release).
 *
 * DuckDB allows concurrent readers but serializes writers per file, and its
 * result streams keep a connection busy until they are drained, so the default
 * strategy is a single serialized connection. A pool is available for read-heavy
 * workloads but cannot make writes concurrent on the same database file.
 *
 * DuckDB has no query that reports whether a connection is inside a
 * transaction, so neither strategy declares a transaction-state predicate. The
 * generic SQL client then cleans up with an unconditional `ROLLBACK`, treating
 * DuckDB's "no transaction is active" as the clean case, instead of acting on a
 * state the driver would have had to guess from the SQL text.
 *
 * Both strategies reuse the generic SQL client facilities instead of keeping a
 * private lease queue: {@link serializedConnections} delegates to
 * `Client.makeSqliteAcquirers`, and {@link pooledConnections} leases from the
 * core `Pool`.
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
 * The connection leasing and transaction-recovery facilities a DuckDB client
 * needs, produced from one `DuckDBInstance`.
 *
 * **Details**
 *
 * DuckDB does not report transaction state, so the provider cannot say whether
 * a connection is inside a transaction. `onCommitFailure` is the only recovery
 * point: it runs on the transaction's connection after `COMMIT` fails, rolls it
 * back, and treats DuckDB's "no transaction is active" answer as success.
 *
 * @internal
 * @since 4.0.0
 */
interface DuckdbConnectionProvider {
  readonly acquirer: Acquirer
  readonly borrower: Borrower
  /**
   * Acquirer used to start a top-level transaction. Defaults to `acquirer`.
   */
  readonly transactionAcquirer?: Acquirer | undefined
  /**
   * Recovery run on the transaction's connection when `COMMIT` fails. It rolls
   * the connection back unconditionally; "no transaction is active" means there
   * was nothing to roll back. Any other failure invalidates the connection.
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
   * Row representation read by the connections this strategy opens. Defaults
   * to `"js"`; the client passes its own configuration here.
   */
  readonly resultRepresentation?: "js" | "json" | "raw" | undefined
}

/**
 * The core acquirer reused by {@link serializedConnections} describes a
 * connection it had to poison as a "SQLite" connection. DuckDB users must not
 * see another driver's brand, so the same failure is re-labelled here with the
 * driver's own message and the core cause is preserved.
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
 * Connection strategy that opens one connection and serializes every
 * statement, transaction and reserved connection through it.
 *
 * **Details**
 *
 * The lease is `Client.makeSqliteAcquirers` over a one-permit semaphore. No
 * `isTransaction` predicate is passed because DuckDB cannot answer one: the
 * strategy inherits the generic fallback, which rolls back after a failed
 * `COMMIT` and counts "no transaction is active" as clean. A cleanup failure
 * poisons the connection instead of silently handing it out.
 *
 * The single connection is a session. A raw `BEGIN` through the client is the
 * caller's to close, and later statements intentionally continue it; transactions
 * that need automatic cleanup go through `withTransaction`.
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
 * statement; transactions hold a connection for their whole duration. DuckDB
 * allows concurrent readers, but concurrent writers on one file conflict, so
 * a pool is only useful for read-heavy workloads.
 *
 * **Details**
 *
 * Leasing comes from the core `Pool.makeWithTTL`: connections are exclusive
 * (one borrower at a time), idle connections are reclaimed after 60 seconds of
 * use, and a failed `COMMIT` rollback invalidates the connection instead of
 * returning it to the pool.
 *
 * A borrow cannot continue a transaction the previous borrower opened: the
 * lease ends with the statement, so the caller has no way to reach the same
 * connection again. Before every lease the strategy therefore rolls the
 * connection back, accepting "no transaction is active". This is the pool's
 * explicit answer to the fact that DuckDB cannot report transaction state; it
 * also stops a script that leaves a transaction open from contaminating the
 * next borrower. Transactions inside one Effect flow are unaffected because
 * `withTransaction` holds its connection for the whole transaction.
 *
 * There is no other health check, and the pool cannot make writes concurrent
 * on one file.
 *
 * The size is validated when the client builds its strategy, not when the
 * strategy value is created: an invalid size fails with a non-retryable
 * `SqlError` on the effect's error channel, like every other construction
 * failure, instead of throwing before the Effect exists.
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

    // Rolls a leased connection back before the next borrower sees it. A
    // transaction opened by an earlier statement or script cannot be continued
    // through a different lease, so it must not be inherited.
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
