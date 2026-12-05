# DuckDB migrations

`DuckdbMigrator` is the DuckDB adapter for the shared Effect SQL migrator. It
reuses `Migrator.make`, so the loaders (`fromRecord`, `fromGlob`,
`fromFileSystem`, ...), `MigrationError` kinds and the `run` / `layer` interface
are the same as every other dialect. This document records the DuckDB-specific
parts: the migrations table, the transaction around a batch, the concurrency
model, and the schema dump.

Everything below was verified against DuckDB 2.0.1 / `@duckdb/node-api`
2.0.1-r.1 on 2026-12-05 and is pinned by
`test/integration/Migrator.test.ts`.

## Quick start

```ts
import { DuckdbClient, DuckdbMigrator } from "@effect/sql-duckdb"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"

const createUsers = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE users (id INTEGER PRIMARY KEY, name VARCHAR NOT NULL)`
})

const migrations = DuckdbMigrator.layer({
  loader: DuckdbMigrator.fromGlob(import.meta.glob("./migrations/*.ts"))
}).pipe(Layer.provide(DuckdbClient.layer({ filename: "app.duckdb" })))

const program = Effect.gen(function*() {
  const applied = yield* DuckdbMigrator.run({
    loader: DuckdbMigrator.fromRecord({ "1_create_users": createUsers })
  })
  yield* Effect.logInfo(`applied ${applied.length} migrations`)
})
```

Pass `schemaDirectory` to also write a schema dump; that requires
`FileSystem.FileSystem` and `Path.Path` in the environment.

`run` returns the applied `[id, name]` pairs and `[]` when everything is
already applied. `layer` runs the same effect during layer construction.

## Executable example

The program below applies two migrations and reruns them to show the second
run is a no-op:

<!-- example: examples/migrate.ts -->

```ts
import { DuckdbClient, DuckdbMigrator } from "@effect/sql-duckdb"
import { Effect, Path } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"

// Migrations are effects keyed by `<id>_<name>` and run once, in numeric id
// order. A real application keeps each migration in its own file and loads
// them with `DuckdbMigrator.fromFileSystem`.
const loader = DuckdbMigrator.fromRecord({
  "0001_create_people": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`create table people (id integer primary key, name varchar)`
  }),
  "0002_seed_people": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`insert into people values (${1}, ${"Ada"}), (${2}, ${"Bob"})`
  })
})

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    const applied = yield* DuckdbMigrator.run({ loader }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provide(Path.layer)
    )

    // A second run is a no-op: applied migrations are recorded and skipped.
    const rerun = yield* DuckdbMigrator.run({ loader }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provide(Path.layer)
    )

    const rows = yield* sql`select id, name from people order by id`
    return { applied, rerun, rows }
  })
)
```

## Migrations table

The default table is `effect_sql_migrations`, with the SQLite-style DDL that
DuckDB accepts:

```sql
CREATE TABLE IF NOT EXISTS effect_sql_migrations (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
)
```

`created_at` is filled by the column default, so the driver only inserts
`migration_id` and `name`. The table is created outside the batch transaction
and survives a failed batch; the rows of a failed batch are rolled back with it.

## One transaction per batch

DuckDB supports transactional DDL, so the shared migrator's default path
applies unchanged: the batch is one explicit transaction, and
`transactional` is never turned off for DuckDB.

- All pending rows are inserted into the migrations table up front, inside the
  transaction.
- Each migration runs in order on the same connection.
- Any failure rolls the whole transaction back: tables, indexes, views,
  sequences and migration rows from the batch all disappear. There is no
  half-applied state.
- The connection is reusable afterwards.

There is no `SAVEPOINT` in DuckDB, so a batch cannot be partially committed and
a nested `withTransaction` cannot recover one migration. DuckDB also aborts an
explicit transaction on any error by default
(`ALL_ERRORS_INVALIDATE_TRANSACTION`), which is why the migrator rolls back on
the first failure instead of trying to continue.

A migration body that contains several statements must use
`sql.unsafe(script).unprepared`. Inside the batch transaction the script is
atomic; outside it every statement would autocommit.

## Ordering, idempotency, duplicates

- Migrations are ordered by numeric id (`1`, `2`, `10`), not by file name or
  string order.
- Only ids greater than the latest recorded id are applied. Re-running the same
  loader returns `[]` and inserts no new rows.
- Two loader entries that resolve to the same numeric id fail with
  `MigrationError` `kind: "Duplicates"` before anything runs.
- An empty loader returns `[]`; the migrations table is still ensured and no
  schema dump is written.

## Concurrency and locking

DuckDB is an embedded, single-writer database, so there is no advisory lock to
take. The behavior depends on whether the competing migrator is another process
or another client in the same process.

**Another process.** A second process cannot open the same file for writing
while the first one holds it. It fails at connect with a conflicting-lock error,
which the driver classifies as a retryable `LockTimeoutError`. Migration
therefore never runs concurrently across processes: the second process fails
before the migrator starts. Run migrations in one step of a deployment, before
other processes open the database read-write. (See
[TRANSACTIONS.md](./TRANSACTIONS.md) for the file-lock details.)

**Another client in the same process.** Clients for the same file share one
`DuckDBInstance` and open separate connections. Two migrator runs then race on
the write lock inside DuckDB's snapshot isolation. The winner commits; the
loser fails on whichever statement first writes after the winner took the lock,
with

```text
TransactionContext Error: Conflict on update!
```

The shared migrator wraps a failing migration or statement as
`MigrationError` with `kind: "Failed"`, so the loser receives a
`MigrationError` whose `cause` is a **retryable** `SqlError` with reason
`SerializationError`. Nothing from the loser's batch is committed. Retry the
whole `DuckdbMigrator.run` after the winner finishes; the retry sees the
committed rows and returns `[]`:

```ts
yield * DuckdbMigrator.run({ loader }).pipe(
  Effect.retry({
    while: (error) =>
      error._tag === "MigrationError" &&
      error.cause !== undefined &&
      SqlError.isSqlError(error.cause) &&
      error.cause.isRetryable
  })
)
```

Do not retry a single migration or a nested transaction: DuckDB aborted the
loser's whole transaction, so only the entire batch can be replayed.

The shared migrator has a `Locked` path that turns a constraint conflict on the
migration-table insert into "another migrator is running" and returns `[]`.
DuckDB reports the same race as a transaction conflict instead of a constraint
violation, so that path is not taken here; `SerializationError` is surfaced
rather than hidden, because the racing batch may have failed and left nothing
applied. This is the predictable failure mode the tests pin.

## Schema dump

Set `schemaDirectory` to write `<schemaDirectory>/_schema.sql` after a batch
that applied at least one migration. The dump needs `FileSystem` and `Path` in
the environment, like the PostgreSQL adapter.

The dump is rendered from DuckDB's catalog, because DuckDB has no `pg_dump`
equivalent and the CLI is not a dependency:

| Section   | Source                                            |
| --------- | ------------------------------------------------- |
| schemas   | `duckdb_schemas()` (non-`main`, current database) |
| sequences | `duckdb_sequences()`                              |
| tables    | `duckdb_tables()` (not internal, not temporary)   |
| views     | `duckdb_views()` (not internal, not temporary)    |
| indexes   | `duckdb_indexes()`                                |
| rows      | the migrations table, ordered by `migration_id`   |

Each statement is the DDL DuckDB stored, terminated with `;`, and sections are
emitted in dependency order: schemas, sequences, tables, views, indexes, then
`INSERT` statements for the migration rows. Tables, views and indexes keep
their stored DDL, so quoted, mixed-case and nested-schema names are recreated
as DuckDB recorded them. DuckDB canonicalizes identifiers that are already
case-insensitive when it stores the DDL (it may drop quotes around them), but
replay resolves them to the same object because those names are compared
case-insensitively.

One correction is applied: DuckDB stores a sequence's DDL without its schema
(`CREATE SEQUENCE counter ...`), even when it lives in a nested schema. The
dump re-qualifies the name (`CREATE SEQUENCE "app"."counter" ...`) so replaying
it does not move the sequence into `main`.

The dump contains schema and migration bookkeeping, not table data. It can be
replayed into an empty database with
`sql.unsafe(dump).unprepared`: `test/integration/Migrator.test.ts` does exactly
that and asserts the table, view, index, sequence and migration rows exist
afterwards.

Not covered yet: user-defined types (`CREATE TYPE ... ENUM`), macros, column
comments and the current value of a sequence. They are visible in the catalog
but have no complete stored DDL on 2.0.1. Add them when a consumer needs them.

## Tests

`test/integration/Migrator.test.ts` covers this document end to end:

| Contract                                       | Case                                                           |
| ---------------------------------------------- | -------------------------------------------------------------- |
| ordered apply, records with default timestamp  | `applies pending migrations in order and records them`         |
| idempotent rerun                               | `is idempotent: ...`                                           |
| numeric id ordering                            | `compares migration ids numerically, not lexically`            |
| whole-batch rollback on failure                | `rolls the whole batch back when a migration fails`            |
| duplicate ids rejected before touching the db  | `rejects duplicate migration ids before touching the database` |
| file database and a new client sees the rows   | `runs on a file database and a new client sees ...`            |
| empty loader                                   | `fails an empty migration set without touching anything`       |
| concurrent run is retryable, no partial state  | `a concurrent run on the same file fails retryably ...`        |
| dump sections and migration rows               | `dumps schemas, tables, views, indexes, sequences ...`         |
| mixed-case identifiers and a custom table name | `schema dump keeps mixed-case identifiers ...`                 |
| dump replays into an empty database            | `the generated dump replays into an empty database`            |
| `layer` applies during construction            | `layer runs the migrations during layer construction`          |
