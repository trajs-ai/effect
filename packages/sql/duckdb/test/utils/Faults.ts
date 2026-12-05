/**
 * Fault injection: SQL that makes DuckDB raise a real error of a known
 * category.
 *
 * **Details**
 *
 * DuckDB 2.0.1 errors are plain `Error` objects: `errorType`, `code` and
 * `errno` are `undefined` and `Object.keys(error)` is empty, so the only
 * reliable signal is the `<Category> Error:` prefix in `message`. Rather than
 * inventing fake messages, every fault below runs against a real database and
 * fails for the reason the category names.
 *
 * {@link faults} covers the categories that can be triggered deterministically
 * in-process. Two categories are deliberately not in the default set:
 *
 * - `Out of Memory Error` needs a memory-limited instance plus a query large
 *   enough to exceed it, which is slow and machine-dependent.
 * - `Not Implemented Error` and `Internal Error` have no stable, portable
 *   trigger on 2.0.1.
 * - `Permission Error` is reported as `Invalid Input Error` by 2.0.1 when
 *   writing to a read-only database, so it belongs to a separate assertion
 *   rather than a distinct category.
 *
 * `HTTP Error` requires network access and is exported separately as
 * {@link networkFault}. Tests that use it must be opt-in.
 *
 * The error classification task (TRAJS-8) should extend this module, not
 * scatter trigger SQL through its tests.
 *
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { join } from "node:path"

/**
 * Paths a fault may reference. Supplied by the fixture so no test hard-codes a
 * temporary directory.
 *
 * @since 4.0.0
 */
export interface FaultContext {
  readonly directory: string
  readonly filename: string
}

/**
 * A SQL-triggered fault: a sequence of statements whose last statement is
 * expected to fail with {@link category}.
 *
 * @since 4.0.0
 */
export interface SqlFault {
  readonly name: string
  /** DuckDB message prefix, without the trailing ` Error:`. */
  readonly category: string
  readonly statements: (context: FaultContext) => ReadonlyArray<string>
  /** True when the fault needs network access and must not be in the default gate. */
  readonly network?: boolean
}

const fixed = (category: string, sql: string): SqlFault => ({
  name: category.toLowerCase().replaceAll(" ", "-"),
  category,
  statements: () => [sql]
})

/**
 * A query heavy enough that interrupting it is observable, but cheap to start.
 *
 * @since 4.0.0
 */
export const EXPENSIVE_SQL = "select count(*) from range(10000000000) a, range(1000) b"

/**
 * Real, deterministic DuckDB errors keyed by the behavior they exercise.
 *
 * @since 4.0.0
 */
export const faults = {
  parser: fixed("Parser", "SELEC 1"),
  binder: fixed("Binder", "select missing_column from range(1)"),
  catalog: fixed("Catalog", "select * from missing_table"),
  unique: {
    name: "unique-violation",
    category: "Constraint",
    statements: () => [
      "create table unique_fault (id integer primary key)",
      "insert into unique_fault values (1)",
      "insert into unique_fault values (1)"
    ]
  },
  notNull: {
    name: "not-null-violation",
    category: "Constraint",
    statements: () => [
      "create table not_null_fault (id integer not null)",
      "insert into not_null_fault values (null)"
    ]
  },
  conversion: fixed("Conversion", "select 'abc'::integer"),
  invalidInput: fixed("Invalid Input", "select error('injected fault')"),
  transactionContext: fixed("TransactionContext", "rollback"),
  nestedTransaction: {
    name: "nested-transaction",
    category: "TransactionContext",
    statements: () => ["begin", "begin"]
  },
  resourceInUse: {
    name: "resource-in-use",
    category: "Resource In Use",
    statements: (context) => [
      `attach '${context.filename}' as first_attach`,
      `attach '${context.filename}' as second_attach`
    ]
  },
  savepoint: {
    name: "savepoint",
    category: "Parser",
    statements: () => ["savepoint sp1"]
  },
  io: {
    name: "io",
    category: "IO",
    statements: (context) => [`copy (select 1) to '${join(context.directory, "missing", "out.csv")}'`]
  }
} as const satisfies Record<string, SqlFault>

/**
 * `HTTP Error` trigger. Requires network access because DuckDB downloads the
 * extension, so it is excluded from {@link faults} and from the default gate.
 *
 * @since 4.0.0
 */
export const networkFault: SqlFault = {
  ...fixed("HTTP", "install nonexistent_effect_test_extension"),
  name: "http",
  network: true
}

/**
 * Runs a fault's statements in order. The effect succeeds only if the fault
 * did not trigger, which a test should treat as a broken fixture.
 *
 * @since 4.0.0
 */
export const runFault = (
  client: Pick<SqlClient.SqlClient, "unsafe">,
  fault: SqlFault,
  context: FaultContext
): Effect.Effect<void, SqlError> =>
  Effect.forEach(
    fault.statements(context),
    (statement) => client.unsafe(statement).pipe(Effect.asVoid),
    { discard: true }
  )

/**
 * Runs a fault and returns the `SqlError` it produced.
 *
 * @since 4.0.0
 */
export const captureFault = (
  client: Pick<SqlClient.SqlClient, "unsafe">,
  fault: SqlFault,
  context: FaultContext
): Effect.Effect<SqlError, void> => Effect.flip(runFault(client, fault, context))

/**
 * Statement used by the open-result fault: more rows than one streaming chunk,
 * so the reader holds the connection while rows remain unread.
 *
 * @since 4.0.0
 */
export const STREAM_SQL = "select * from range(100000) r(i)"

/**
 * Captures the rejection of a raw driver call. The effect dies when the call
 * unexpectedly succeeds, because every caller uses it to prove a failure
 * exists.
 *
 * @since 4.0.0
 */
export const captureRawRejection = (run: () => Promise<unknown>): Effect.Effect<unknown> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => cause
  }).pipe(
    Effect.matchEffect({
      onFailure: Effect.succeed,
      onSuccess: () => Effect.die("expected the DuckDB statement to fail")
    })
  )

/**
 * Fails a statement after an earlier error aborted the explicit transaction.
 * The intermediate catalog failure is the trigger, so it is ignored on
 * purpose; the statement under test is the one after it.
 *
 * @since 4.0.0
 */
export const captureAbortedTransaction = (
  client: Pick<SqlClient.SqlClient, "unsafe">
): Effect.Effect<SqlError, SqlError> =>
  Effect.gen(function*() {
    yield* client.unsafe("begin")
    yield* client.unsafe("select * from missing_after_begin").pipe(Effect.ignore)
    return yield* client.unsafe("select 1").pipe(
      Effect.matchEffect({
        onFailure: (error) => Effect.succeed(error),
        onSuccess: () => Effect.die("expected the aborted transaction to reject the statement")
      })
    )
  })

/**
 * Leaves a streaming result undrained and captures the failure of the next
 * statement on the same connection.
 *
 * @since 4.0.0
 */
export const captureOpenResultError = (
  connection: Duckdb.DuckDBConnection
): Effect.Effect<unknown> =>
  Effect.gen(function*() {
    const reader = yield* Effect.promise(() => connection.streamAndReadUntil(STREAM_SQL, 2048))
    return yield* Effect.ensuring(
      captureRawRejection(() => connection.run("select 1")),
      Effect.sync(() => reader.closeSync())
    )
  })

/**
 * Starts a transaction on `transaction`, makes a competing connection modify
 * the same row, and captures the write conflict. Both transactions are rolled
 * back before returning.
 *
 * @since 4.0.0
 */
export const captureWriteConflict = (
  transaction: Pick<SqlClient.SqlClient, "unsafe">,
  competing: Duckdb.DuckDBConnection
): Effect.Effect<unknown, SqlError> =>
  Effect.gen(function*() {
    yield* transaction.unsafe("begin")
    yield* transaction.unsafe("update write_conflict_fault set value = 1 where id = 1")
    yield* Effect.promise(() => competing.run("begin"))
    const error = yield* captureRawRejection(() =>
      competing.run("update write_conflict_fault set value = 2 where id = 1")
    )
    yield* Effect.promise(() => competing.run("rollback"))
    yield* transaction.unsafe("rollback").pipe(Effect.ignore)
    return error
  })

/**
 * Starts {@link EXPENSIVE_SQL} on a raw connection, interrupts it, and returns
 * the rejection DuckDB produced.
 *
 * **When to use**
 *
 * Use only in `it.live`: the query runs on a real worker thread and the fixture
 * must wait real time before interrupting it. This is the documented exception
 * to "no sleep in tests" — the sleep creates the race the test needs, it does
 * not stand in for waiting on a scheduled effect.
 *
 * @since 4.0.0
 */
export const interruptQuery = (
  connection: Duckdb.DuckDBConnection,
  sql = EXPENSIVE_SQL,
  delay: Duration.Input = "50 millis"
): Effect.Effect<unknown> =>
  Effect.gen(function*() {
    let captured: unknown
    const running = connection.run(sql).then(
      () => undefined,
      (cause) => {
        captured = cause
      }
    )
    yield* Effect.sleep(delay)
    connection.interrupt()
    yield* Effect.promise(() => running)
    return captured
  })
