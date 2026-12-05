# DuckDB transactions and concurrency

DuckDB is an embedded, single-writer database with full ACID transactions and
snapshot isolation. That makes most of `SqlClient.withTransaction` map
directly, but three engine constraints shape this driver:

- there is no `SAVEPOINT`, so a nested transaction cannot be its own level;
- an explicit transaction is aborted by any error by default, so catching the
  error does not make the transaction usable again;
- a multi-statement string runs statement by statement, not as one transaction.

Everything below was verified against DuckDB 2.0.1 / `@duckdb/node-api`
2.0.1-r.1 on 2026-12-05 and is pinned by
`test/integration/Transactions.test.ts`.

## Quick start

```ts
import { Effect } from "effect"
import { SqlClient } from "effect/sql"

const transfer = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql.withTransaction(
    Effect.gen(function*() {
      yield* sql`update account set balance = balance - 10 where id = 1`
      yield* sql`update account set balance = balance + 10 where id = 2`
    })
  )
})
```

`withTransaction` issues `BEGIN` before the body and, on success, `COMMIT`. If
the body fails, dies or is interrupted, it issues `ROLLBACK` and re-raises the
original failure. The transaction control statements run unprepared, so a
failed `PREPARE` can never prevent cleanup.

Isolation is DuckDB's snapshot isolation, the equivalent of PostgreSQL's
repeatable read. There is no `SET TRANSACTION`, and `BEGIN ISOLATION LEVEL ...`
is a parser error; an isolation level cannot be selected per transaction. Do
not pass `SqlClient.BeginTransaction` an isolation-level statement: the driver
sends the statement as given, and DuckDB rejects it.

## Executable example

A transfer commits, a transfer that drives a balance negative rolls back, and
the final balances show only the first:

<!-- example: examples/transaction.ts -->

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    yield* sql`create table account (id integer primary key, balance integer check (balance >= 0))`
    yield* sql`insert into account values (${1}, ${100}), (${2}, ${0})`

    // BEGIN / COMMIT. A nested `withTransaction` joins the open transaction,
    // because DuckDB has no SAVEPOINT.
    yield* sql.withTransaction(
      Effect.gen(function*() {
        yield* sql`update account set balance = balance - ${10} where id = ${1}`
        yield* sql`update account set balance = balance + ${10} where id = ${2}`
      })
    )

    // A failing body rolls the whole transaction back. Catch it outside
    // `withTransaction`: DuckDB aborts the transaction on the first error, so
    // the body cannot recover in place.
    const secondTransfer = yield* sql.withTransaction(
      Effect.gen(function*() {
        yield* sql`update account set balance = balance - ${1000} where id = ${1}`
        yield* sql`update account set balance = balance + ${1000} where id = ${2}`
      })
    ).pipe(Effect.catchTag("SqlError", () => Effect.succeed("rolled back")))

    const balances = yield* sql`select id, balance from account order by id`
    return { secondTransfer, balances }
  })
)
```

## Nested transactions join the outer one

DuckDB rejects `SAVEPOINT` with a parser error, and a second `BEGIN` inside a
transaction with `TransactionContext Error: cannot start a transaction within a
transaction`. A nested `withTransaction` therefore cannot open a savepoint or a
second transaction.

The driver gives a nested call **join semantics** by passing
`transactionNesting: "join"` to the core SQL client: it runs the body on the
transaction already open in the calling fiber, emits no `SAVEPOINT`, and
commits nothing on its own. The outer call remains the only commit point.

```ts
yield * sql.withTransaction(
  Effect.gen(function*() {
    yield* sql`insert into audit values ('outer')`
    // Same transaction: no SAVEPOINT, no second BEGIN.
    yield* sql.withTransaction(sql`insert into audit values ('inner')`)
  })
)
// Both rows are committed together by the outer COMMIT.
```

Consequences to keep in mind:

- A nested failure propagates to the outer body; if it is not handled, the
  outer `withTransaction` rolls the whole transaction back.
- Catching a failing nested transaction does **not** give partial rollback.
  DuckDB invalidates the whole transaction on the error (see below), so the
  next statement still fails.
- A nested call made from a fiber that already left the outer transaction runs
  on an ended transaction and fails with `the transaction has already ended`,
  instead of silently starting a new one.

## An error aborts the transaction

Since DuckDB 2.0 the default policy is
`ALL_ERRORS_INVALIDATE_TRANSACTION`: any error inside an explicit transaction
aborts it. Every later statement fails with

```text
TransactionContext Error: Current transaction is aborted (please ROLLBACK)
```

The only recovery is to end the transaction: `ROLLBACK` (or `COMMIT`, which
DuckDB executes as a rollback when the transaction is aborted). Statements that
were already executed are discarded.

This is why `withTransaction` treats the first failure as terminal: it rolls
back instead of continuing. Catching the `SqlError` inside the body hides the
first failure from the transaction wrapper, but the engine has already aborted
the transaction, so the next statement fails too. Use `Effect.catchAll` outside
`withTransaction`, not inside it, when you want to continue after a failure.

To restore the pre-2.0 behavior for parser, binder and catalog errors, set
DuckDB's setting through the client's `options`:

```ts
DuckdbClient.layer({
  filename: "app.duckdb",
  options: {
    default_transaction_invalidation_policy: "SYNTACTIC_ERRORS_DO_NOT_INVALIDATE"
  }
})
```

With that policy a syntax, binder or catalog error leaves the transaction
usable; every other error still invalidates it. The setting belongs to the
DuckDB instance, and clients for the same file share one cached instance, so
the first client to open the file decides it. The default remains
`ALL_ERRORS_INVALIDATE_TRANSACTION`.

## Multi-statement strings are not one transaction

A compiled statement may contain exactly one SQL statement; `execute` rejects a
multi-statement string with a `SqlSyntaxError`. A script goes through
`sql.unsafe(script).unprepared`, and DuckDB runs it statement by statement:

- outside a transaction, each statement autocommits, so a failure later in the
  script leaves the earlier statements committed;
- inside `withTransaction`, the whole script runs in the explicit transaction,
  and a failure rolls back every statement of the script.

```ts
// Not atomic: the two inserts remain after the last statement fails.
yield * sql.unsafe("insert into t values (1); insert into t values (2); select * from missing").unprepared

// Atomic: the failure rolls the whole script back.
yield * sql.withTransaction(
  sql.unsafe("insert into t values (1); insert into t values (2); select * from missing").unprepared
)
```

## Concurrency model

DuckDB allows many connections in one process. Reads run in parallel; writes are
serialized. One database file has a single writing process: a second process
that opens the same file for writing fails with a conflicting-lock error, which
the driver classifies as `LockTimeoutError`.

The client's default connection strategy is `serializedConnections`: one
connection per client, and every statement, stream and transaction from that
client queues for it. This is the safest default for an embedded database
because a transaction and a streaming result both need their connection for
their whole duration. The trade-off is that a long stream or a long
transaction also serializes unrelated reads from the same client.

`pooledConnections(n)` opens up to `n` connections and leases one per
statement; transactions keep theirs until they end. Use it for read-heavy
workloads:

```ts
const sql = yield * DuckdbClient.make({
  filename: "app.duckdb",
  connectionStrategy: DuckdbClient.pooledConnections(4)
})
```

The pool is the core `Pool` with exclusive checkouts, a 60-second idle
time-to-live, and a failed-`COMMIT` cleanup that invalidates the connection
instead of returning it to the pool. It does not provide other health checks.
The size is validated when the strategy is constructed, before any Effect runs.

It does not make writes parallel. Two transactions that modify the same row are
resolved optimistically: the second writer fails immediately with

```text
TransactionContext Error: Conflict on update!
```

which the driver classifies as a retryable `SerializationError`. The application
must retry the **whole** transaction, not the failed statement, because the
conflicting statement leaves its transaction aborted:

```ts
import { Schedule } from "effect"

yield* sql.withTransaction(transfer).pipe(
  Effect.retry({
    while: (error) => error.reason._tag === "SerializationError",
    schedule: Schedule.exponential("10 millis").pipe(Schedule.jittered),
    times: 5
  })
)
```

Retry only the outermost `withTransaction`. Retrying a nested call cannot
recover a transaction the engine already aborted, and re-running the body may
repeat side effects, so keep non-transactional side effects out of the retried
effect.

## Read-only connections

```ts
const reader = yield * DuckdbClient.make({
  filename: "app.duckdb",
  readOnly: true
})
```

`readOnly` maps to DuckDB's `access_mode = READ_ONLY`. Reads work as usual;
writes fail with `Invalid Input Error: ... attached in read-only mode`, which
the driver classifies as a non-retryable `AuthorizationError`. DuckDB holds the
write lock for the lifetime of a read-write instance, so the writer must be
closed before the same file can be opened read-only.

## Long transactions, WAL and checkpoints

DuckDB writes into a write-ahead log and folds it into the main file at a
checkpoint. An open transaction pins the state the checkpoint would need, so a
long transaction keeps the WAL from being checkpointed and grows it, and it
holds the write lock for the whole duration. Keep transactions short, do the
non-database work outside them, and prefer one explicit transaction over a
long-lived interactive one. DuckDB 2.0.1 has no statement timeout; cancel a
runaway statement with `connection.interrupt()` (the driver does this when a
fiber is interrupted or a stream is stopped early).

## Differences from PostgreSQL and ClickHouse

| Topic               | DuckDB (this driver)                                   | PostgreSQL                                         | ClickHouse                                          |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------- | --------------------------------------------------- |
| Isolation           | snapshot isolation, not selectable                     | READ COMMITTED by default, selectable per txn      | no snapshot isolation for multi-statement workloads |
| Nested transactions | join the outer transaction; no savepoints              | `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`              | none                                                |
| Error in a txn      | aborts the whole transaction by default                | aborts the transaction (needs ROLLBACK)            | n/a for single statements                           |
| Write conflicts     | optimistic, fail immediately, retry the whole txn      | row locks, deadlocks, retry serialization/deadlock | no row-level transaction conflicts                  |
| Multi-statement     | one statement per compiled query; scripts autocommit   | multi-statement protocol message runs as one txn   | multi-statement queries, no transaction rollback    |
| Writers             | one writing process per file                           | many concurrent writers                            | many concurrent inserts                             |
| Long transactions   | grow the WAL, block checkpointing, hold the write lock | grow the WAL, hold locks                           | no transaction-length cost of this kind             |
| Read-only           | `access_mode = READ_ONLY`, writer must be closed first | `default_transaction_read_only`, concurrent        | `readonly` user setting, concurrent                 |

## Tests

`test/integration/Transactions.test.ts` covers this document end to end:

| Contract                                            | Case                                                                                   |
| --------------------------------------------------- | -------------------------------------------------------------------------------------- |
| commit on success                                   | `commits on success`                                                                   |
| rollback on failure, connection reusable            | `rolls back when the body fails`                                                       |
| nested join, no `SAVEPOINT`, no intermediate commit | `nested withTransaction joins the outer transaction without SAVEPOINT`                 |
| nested failure rolls back the outer transaction     | `a failing nested transaction rolls back the outer transaction`                        |
| error aborts; catching does not recover             | `an error aborts the transaction and later statements fail until rollback`             |
| explicit `BEGIN` / `ROLLBACK` / `ABORT`             | `supports explicit BEGIN, ROLLBACK and ABORT`                                          |
| invalidation policy setting                         | `a syntactic error keeps the transaction usable when configured`                       |
| write conflict identified and retried successfully  | `a write conflict is retryable and the retried transaction succeeds`                   |
| reads stay available on another connection          | `reads stay available on a second connection while a transaction holds the write lock` |
| read-only rejects writes                            | `reads work and writes are rejected with an AuthorizationError`                        |
| multi-statement atomicity inside `withTransaction`  | `a multi-statement script is atomic only inside withTransaction`                       |

`test/utils/Faults.ts` keeps the SQL that triggers real aborted transactions and
write conflicts, so these cases do not depend on timing.
