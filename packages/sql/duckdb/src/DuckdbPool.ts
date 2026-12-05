/**
 * Connection leasing for DuckDB clients.
 *
 * **Details**
 *
 * A strategy opens connections from one `DuckDBInstance` and hands them to the
 * generic `SqlClient` as an acquirer (scope-bound) and a borrower
 * (use-and-release), plus the `isTransaction` predicate the client uses to
 * decide whether a nested transaction can join an open one.
 *
 * DuckDB allows concurrent readers but serializes writers per file, and its
 * result streams keep a connection busy until they are drained, so the default
 * strategy is a single serialized connection. A pool is available for read-heavy
 * workloads but cannot make writes concurrent on the same database file.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import type { Acquirer, Borrower, Connection } from "effect/sql/SqlConnection"
import type { SqlError } from "effect/sql/SqlError"
import { makeConnection } from "./DuckdbConnection.ts"
import type { DuckdbConnection } from "./DuckdbConnection.ts"
import type { DuckdbResultRepresentation } from "./DuckdbTypeCodec.ts"

/**
 * The connection leasing and transaction-state facilities a DuckDB client
 * needs, produced from one `DuckDBInstance`.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbConnectionProvider {
  readonly acquirer: Acquirer
  readonly borrower: Borrower
  readonly isTransaction: (connection: Connection) => boolean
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
  readonly resultRepresentation?: DuckdbResultRepresentation | undefined
}

/**
 * Connection strategy that opens one connection and serializes every
 * statement, transaction and reserved connection through it.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const serializedConnections: DuckdbConnectionStrategy = (
  instance,
  options
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> =>
  makeConnectionPool(instance, 1, options?.resultRepresentation ?? "js")

/**
 * Connection strategy that opens `size` connections and leases one per
 * statement; transactions hold a connection for their whole duration. DuckDB
 * allows concurrent readers, but concurrent writers on one file conflict, so
 * a pool is only useful for read-heavy workloads.
 *
 * @stability unstable
 * @category constructors
 * @since 4.0.0
 */
export const pooledConnections = (size: number): DuckdbConnectionStrategy => {
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`DuckdbClient: pool size must be a positive integer, received ${size}`)
  }
  return (instance, options) => makeConnectionPool(instance, size, options?.resultRepresentation ?? "js")
}

const makeConnectionPool = (
  instance: Duckdb.DuckDBInstance,
  size: number,
  representation: DuckdbResultRepresentation
): Effect.Effect<DuckdbConnectionProvider, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const connections = yield* Effect.forEach(
      Array.from({ length: size }, (_, index) => index),
      () => makeConnection(instance, representation),
      { concurrency: "unbounded" }
    )
    const queue = yield* Queue.unbounded<DuckdbConnection>()
    yield* Effect.forEach(connections, (connection) => Queue.offer(queue, connection))

    const release = (connection: DuckdbConnection) => Queue.offer(queue, connection)

    return identity<DuckdbConnectionProvider>({
      acquirer: Effect.acquireRelease(Queue.take(queue), release),
      borrower: (f) => Effect.acquireUseRelease(Queue.take(queue), f, release),
      isTransaction: (connection) => (connection as DuckdbConnection).isTransaction()
    })
  })
