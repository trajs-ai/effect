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
