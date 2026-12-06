/**
 * Transaction state on a reused connection.
 *
 * **Details**
 *
 * DuckDB does not expose whether a connection is inside an explicit
 * transaction, so the driver must not infer it from the SQL text. These cases
 * pin the consequences that matter when a connection is reused: the
 * failed-COMMIT cleanup ends a transaction the script opened, accepts a script
 * that already committed, and a pooled statement never runs inside a
 * transaction another borrower left behind.
 *
 * @since 4.0.0
 */
import { DuckdbClient, DuckdbPool } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import { tempDatabase, withFileClient } from "./utils.ts"

const countRows = (client: Pick<DuckdbClient.DuckdbClient, "unsafe">, table: string) =>
  Effect.map(
    client.unsafe<{ readonly n: number }>(`select count(*)::integer as n from ${table}`),
    (rows) => rows[0].n
  )

describe("transaction state is never inferred from SQL text", () => {
  it.effect("the failed-COMMIT cleanup accepts a script that already committed", () =>
    withFileClient((client) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const provider = yield* DuckdbPool.serializedConnections(client.instance)

        yield* Effect.scoped(
          Effect.gen(function*() {
            const connection = yield* provider.acquirer
            // The script opens and closes its own transaction. A failed COMMIT
            // runs the cleanup on this connection afterwards; "no transaction
            // is active" means there is nothing left to roll back, not that the
            // connection is broken.
            yield* connection.executeUnprepared("BEGIN; insert into tx values (1); COMMIT", [], undefined)
            yield* provider.onCommitFailure!(connection)
          })
        )

        // The connection was not poisoned: the next lease can still run a
        // statement and it sees the committed row.
        const rows = yield* provider.borrower((connection) =>
          connection.executeValues("select id from tx", [], undefined)
        )
        assert.deepStrictEqual(rows, [[1]])
      })
    ))

  it.effect("the failed-COMMIT cleanup ends a transaction a comment-prefixed BEGIN opened", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const provider = yield* DuckdbPool.serializedConnections(client.instance)
        const reader = yield* DuckdbClient.make({ filename: database.filename }).pipe(
          Effect.provide(Reactivity.layer)
        )

        yield* Effect.scoped(
          Effect.gen(function*() {
            const connection = yield* provider.acquirer
            yield* connection.executeUnprepared("/* tx */ BEGIN; insert into tx values (1)", [], undefined)

            // The uncommitted row stays invisible to another connection.
            assert.deepStrictEqual(yield* reader`select id from tx`, [])

            // `/* tx */ BEGIN` opens a real transaction, so the cleanup must
            // roll it back even though the text does not start with `BEGIN`.
            yield* provider.onCommitFailure!(connection)

            // The cleanup released the transaction: this insert autocommits.
            yield* connection.executeUnprepared("insert into tx values (2)", [], undefined)
          })
        )

        assert.deepStrictEqual(yield* reader`select id from tx`, [{ id: 2 }])
      })
    ))

  it.effect("the failed-COMMIT cleanup ends a transaction a later statement opened", () =>
    withFileClient((client, database) =>
      Effect.gen(function*() {
        yield* client`create table tx (id integer)`
        const provider = yield* DuckdbPool.serializedConnections(client.instance)
        const reader = yield* DuckdbClient.make({ filename: database.filename }).pipe(
          Effect.provide(Reactivity.layer)
        )

        yield* Effect.scoped(
          Effect.gen(function*() {
            const connection = yield* provider.acquirer
            yield* connection.executeUnprepared("select 1; BEGIN; insert into tx values (1)", [], undefined)

            assert.deepStrictEqual(yield* reader`select id from tx`, [])

            yield* provider.onCommitFailure!(connection)
            yield* connection.executeUnprepared("insert into tx values (2)", [], undefined)
          })
        )

        assert.deepStrictEqual(yield* reader`select id from tx`, [{ id: 2 }])
      })
    ))

  it.effect("a pooled statement never joins a transaction leaked by an earlier borrow", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      const client = yield* DuckdbClient.make({
        filename: database.filename,
        connectionStrategy: DuckdbClient.pooledConnections(1)
      }).pipe(Effect.provide(Reactivity.layer))

      yield* client`create table tx (id integer)`
      // `pooledConnections` leases per statement, so a transaction opened by a
      // script cannot be continued by the next one. The next borrow must run
      // outside it instead of silently joining the stale transaction.
      yield* client.unsafe("/* tx */ BEGIN; insert into tx values (1)").unprepared

      assert.strictEqual(yield* countRows(client, "tx"), 0)
    }))
})
