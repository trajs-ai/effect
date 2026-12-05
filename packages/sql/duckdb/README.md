# @effect/sql-duckdb

An Effect SQL client for [DuckDB](https://duckdb.org), built on the [`@duckdb/node-api`](https://duckdb.org/docs/stable/clients/node_neo/overview) library.

## Installation

```sh
npm install effect @effect/sql-duckdb
```

## Type mapping

DuckDB types are converted to JavaScript with an explicit contract: `js`,
`json` and `raw` result representations, type-driven parameter binding, and a
validated encoding table for `Date`, arrays, structs, `DECIMAL`, `UUID`, `BLOB`
and the rest. See [TYPES.md](./TYPES.md) for the full table, the known
limitations, and the `SqlSchema` guidance.

## Statement compilation

Templates compile to DuckDB SQL with `?` placeholders. Each interpolated value
becomes exactly one `?` and one bind, in template order, so SQL text and
parameters cannot drift apart. `$1` and `$name` remain valid in hand-written
SQL (for example through `sql.unsafe`) and the compiler passes that text through
untouched.

Identifiers are quoted with `"`, embedded quotes are doubled, and dotted names
are quoted per segment: `sql("catalog.schema.table")` becomes
`"catalog"."schema"."table"`. Records expand through the shared helpers, for
example `sql.insert([{ id: 1 }, { id: 2 }])` becomes
`("id") VALUES (?), (?)`, and `sql.update({ name: "Ada" })` becomes
`"name" = ?`.

DuckDB infers a placeholder's type from its context, and the driver uses that
type when a JavaScript value needs one. Primitives (`number`, `boolean`,
`string`, `bigint`) bind directly; `Date` values bind to `DATE`, `TIMESTAMP`,
`TIMESTAMP_S`/`_MS`/`_NS` and `TIMESTAMPTZ`, either from the target column or
from an explicit cast such as `select ${date}::timestamp`. When DuckDB cannot
infer a type and the value needs one, the driver fails with a message naming the
parameter and suggesting a cast, instead of letting DuckDB report
`Cannot create values of type ANY`.

A compiled statement may contain exactly one SQL statement. Use
`sql.unsafe(script).unprepared` for a multi-statement script; unprepared
execution returns the last statement's result and only accepts a script without
parameters.

## Remote and multi-database access

One client can reach more than one database. `attach` runs each entry once when
the client starts, before the first statement, and the attached catalogs are
shared by every connection the client leases:

```ts
const layer = DuckdbClient.layer({
  attach: [
    { alias: "remote", url: "quack:127.0.0.1:9494", type: "quack", options: { token: "secret" } },
    { alias: "analytics", url: "/data/analytics.duckdb", type: "duckdb", options: { read_only: true } }
  ]
})

// catalog.schema.table — and catalog.schema.schema.table for a nested schema
yield * sql`select * from remote.finance.reports.q1 join analytics.main.events using (id)`
```

Supported `type` values are `duckdb`, `sqlite`, `postgres`, `mysql`, `iceberg`,
`delta` and `quack`. A Quack server is DuckDB 2.0's server mode; it needs a
token of at least four characters, and read/write access works. Two measured
limitations matter before choosing it: Quack 2.0.1 rejects **every
parameterized statement**, and `interrupt()` does not cancel work already
running on the server. [REMOTE.md](./REMOTE.md) has the full measured matrix,
the `CONNECT` vs `ATTACH` decision, reconnection behavior and the follow-ups.

## Errors

DuckDB reports failures as plain `Error` messages with a `<Category> Error:`
prefix. The driver maps those categories to structured `SqlErrorReason` values
and sets `SqlError.isRetryable` from the reason. See
[ERRORS.md](./ERRORS.md) for the full category → reason → retryability table,
the fields kept on the cause, and the log-redaction rules.

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const sql = yield* DuckdbClient.DuckdbClient
  return yield* sql`select * from missing_table`
})

const recovered = program.pipe(
  Effect.catchTag(
    "SqlError",
    (error) => error.isRetryable ? Effect.logWarning(`retryable: ${error.message}`) : Effect.logError(error.message)
  )
)
```

## Executing statements

Every execution member of the underlying `Connection` is implemented:

| Effect                             | Returns                                                    |
| ---------------------------------- | ---------------------------------------------------------- |
| `sql\`...\``                       | row objects in the configured representation               |
| `sql\`...\`.values`                | row arrays, positionally matching the select list          |
| `sql\`...\`.raw`                   | the native `DuckDBResultReader`                            |
| `sql\`...\`.stream`                | a lazy `Stream` of row objects, one native chunk at a time |
| `sql.unsafe(...).unprepared`       | row objects from an unprepared statement or script         |
| `sql.unsafe(...).valuesUnprepared` | row arrays from an unprepared statement                    |

Results use the same `resultRepresentation` (`js`, `json` or `raw`) on every
path, including the stream. Column names are deduplicated the same way
DuckDB's own `deduplicatedColumnNames()` does it, for example `a, a:1`.

**Streaming.** The statement's `.stream` accessor does not read the result
before the first pull. Each pull fetches one `DuckDBDataChunk` — 2,048 rows for
a range scan — converts those rows, and hands them downstream, so memory stays
flat while iterating a large result set. Downstream operators apply
backpressure: rows are only fetched as they are consumed.

A streaming result occupies its connection until it is read to the end or
destroyed. The driver closes it when the stream ends, when the consumer stops
early (`Stream.take`, `Stream.runHead`, ...), and when the enclosing scope is
closed; it calls `connection.interrupt()` first so the engine stops computing
rows nobody will read. After that the connection is immediately reusable — an
early stop never surfaces a `Resource In Use Error`, and the interrupt stays
visible as the `INTERRUPT Error` cause if the statement fails. Interrupting the
consuming fiber behaves the same way.

**Prepared and unprepared.** The driver does not cache prepared statements.
`prepare` is used per execution when parameters are present, because DuckDB
needs the placeholder types to encode `Date`, array, struct and `BLOB` values;
a cache would have to be invalidated on schema changes and would pin statements
per connection for no measured gain. Observable behavior is identical on both
paths — same SQL text, bind order, result conversion and error mapping. The one
difference is intentional: `execute` rejects a multi-statement string, while
`executeUnprepared` accepts a parameterless script and returns the last
statement's result.

## Transactions and concurrency

`SqlClient.withTransaction` maps to `BEGIN` / `COMMIT` / `ROLLBACK` over
DuckDB's snapshot isolation. A nested `withTransaction` joins the transaction
already open in that fiber: DuckDB has no `SAVEPOINT`, so the inner call neither
starts a savepoint nor commits on its own, and the outermost call is the only
commit point.

DuckDB aborts an explicit transaction on any error by default
(`ALL_ERRORS_INVALIDATE_TRANSACTION`), so catching a failure inside the body
does not make the transaction usable again; `withTransaction` rolls back on the
failure path. Pass
`options: { default_transaction_invalidation_policy: "SYNTACTIC_ERRORS_DO_NOT_INVALIDATE" }`
to keep parser, binder and catalog errors non-invalidating.

Writes on one database file are serialized across connections and processes.
The default connection strategy is `serializedConnections`, which serializes
statements, streams and transactions per client; `pooledConnections(n)` allows
parallel reads. A conflicting writer fails immediately with a retryable
`SerializationError`, and the whole transaction must be retried. Open a
read-only database with `readOnly: true`; writes then fail with an
`AuthorizationError`.

See [TRANSACTIONS.md](./TRANSACTIONS.md) for the full contract, the concurrency
model, long-transaction and WAL notes, and the differences from PostgreSQL and
ClickHouse.

## Batch writes

There are four ways to get rows into DuckDB, and they are not
interchangeable. Pick by batch size and source:

| Method              | API                                          | Use when                                                      |
| ------------------- | -------------------------------------------- | ------------------------------------------------------------- |
| `INSERT ... VALUES` | `sql.insert(...)`, `client.insertQuery(...)` | Hundreds to a few thousand rows, or you need row-level SQL    |
| Prepared `INSERT`   | `sql.insert(...)` in a transaction or loop   | Repeated small writes on one connection; moderate batches     |
| Appender            | `DuckdbAppender.fromInstance(...)`           | Tens of thousands of rows and up: the fastest in-process path |
| `COPY ... FROM`     | `DuckdbCopy.copyFrom(client, ...)`           | Loading CSV, Parquet or JSON files, including globs           |

`client.insertQuery` builds one multi-row statement and supports the DuckDB
bulk-insert shapes:

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const sql = yield* DuckdbClient.make({ filename: ":memory:" })
  yield* sql`create table people (id integer primary key, name varchar, score double)`

  // multi-row VALUES
  yield* sql.insertQuery({
    table: "people",
    values: [{ id: 1, name: "Ada", score: 9.5 }, { id: 2, name: "Bob", score: 7.25 }]
  })

  // INSERT ... BY NAME: matches columns by name, fills omitted columns with NULL
  yield* sql.insertQuery({
    table: "people",
    byName: true,
    values: [{ name: "Grace", id: 3 }]
  })

  // INSERT OR IGNORE / INSERT OR REPLACE
  yield* sql.insertQuery({ table: "people", values: [{ id: 1, name: "ignored" }], or: "ignore" })
  yield* sql.insertQuery({ table: "people", values: [{ id: 1, name: "Grace" }], or: "replace" })

  // ON CONFLICT DO NOTHING / DO UPDATE
  yield* sql.insertQuery({
    table: "people",
    values: [{ id: 1, name: "Ada" }],
    onConflict: { action: "update", columns: ["id"], set: { name: "Ada Lovelace" } }
  })
  yield* sql.insertQuery({
    table: "people",
    values: [{ id: 1, name: "Ada" }],
    onConflict: { action: "nothing", columns: ["id"] }
  })
})
```

`DuckdbInsert.insertQuery(options)` returns the compiled `{ sql, params }` when
you need to embed the statement or inspect it. Every value is a bind
parameter, so `DATE`, `TIMESTAMP`, `DECIMAL`, `UUID`, `LIST` and `STRUCT` use
the same encoding contract as the rest of the package (see
[TYPES.md](./TYPES.md)).

### Appender

The Appender buffers rows and commits them on `flush`; it is the fastest path
and the benchmark in `benchmark/Throughput.bench.ts` measures it against a
prepared `INSERT` per row at 100,000 rows. The wrapper is scoped, so the
appender and its dedicated connection close even when the effect fails:

```ts
import { DuckdbAppender } from "@effect/sql-duckdb"
import { Effect } from "effect"

const appendPeople = Effect.gen(function*() {
  const sql = yield* DuckdbClient.make({ filename: ":memory:" })
  yield* sql`create table people (id integer, name varchar)`
  const appender = yield* DuckdbAppender.fromInstance(sql.instance, "people")
  yield* appender.append([1, "Ada"])
  yield* appender.append([2, "Bob"])
  const flushed = yield* appender.flush
  return flushed
})
```

Rows are positional. `undefined` appends the column default, `null` appends
`NULL`, and each cell is validated against the column type before it reaches
the buffer. The Appender has two constraints worth planning for:

- **An unread streaming result blocks appends on the same connection.**
  The wrapper fails with `DuckdbAppenderError` reason `"OpenResult"` and tells
  you to drain or close the result. `DuckdbAppender.fromInstance` uses its own
  connection, so it is not affected by the SQL client's pool.
- **A failed flush discards the rows buffered since the last successful
  flush.** The error carries `pendingRows` and `rowsLost: true`, so the loss is
  reported, never silent. Rows already flushed stay committed.

`makeAppender(connection, table)` wraps a connection you own;
`withAppender(connection, table, f)` is the callback form. `appendAll(rows)`
appends a batch and returns how many rows it accepted.

### COPY

`DuckdbCopy.copyFrom` treats the source path as a **bind parameter**, so a path
coming from user input cannot change the statement. Format keywords and option
keys are validated, and string option values are escaped as SQL literals:

```ts
import { DuckdbCopy } from "@effect/sql-duckdb"

yield* DuckdbCopy.copyFrom(sql, {
  table: "people",
  from: "/data/people.csv",
  format: "csv",
  header: true,
  options: { delim: ";" }
})
```

Omit `format` to let DuckDB infer it from the extension. `COPY TO` is not
wrapped: use `sql.unsafe("copy (select ...) to ? (format parquet)", [path])`,
which also binds the destination path.

## Migrations

`DuckdbMigrator` re-exports the shared migration loaders and error types and
adds `run` / `layer`. A batch is one explicit transaction, so a failing
migration rolls back every table and migration row from that batch; reruns are
idempotent and ordered by numeric id. With `schemaDirectory` it writes a
replayable `_schema.sql` rendered from DuckDB's catalog.

Concurrent migration runs are covered by the single-writer model: a second
process fails to open the file, and a second client in the same process fails
with a retryable `SerializationError` that must be retried for the whole batch.

See [MIGRATIONS.md](./MIGRATIONS.md) for the migrations table, the transaction
and concurrency contract, and the schema dump format.

## Links

- [Website](https://effect.website): documentation, guides, and news.
- [Reference](https://effect.website/docs/v4/api/sql-duckdb): API documentation for this package.
- [Discord](https://discord.gg/effect-ts): ask questions, share what you're building, and talk to the core team.
- [Community](https://effect.website/community-hub): meetups and events, or bring Effect to your own.
- [Issues](https://github.com/Effect-TS/effect/issues): bug reports and feature requests.

## Let's talk

Whether your team is considering Effect, rolling it out, or already running it in production, we'd love to hear from you: what you're building, what works, and what you need from Effect next.

- **Talk to the maintainers.** Introduce your team on [Discord](https://discord.gg/effect-ts) or email [contact@effectful.co](mailto:contact@effectful.co). We're happy to connect privately on Slack or Discord for feedback and help with adoption.
- **Production support.** We're exploring how to better support teams running Effect in production. If your organization has specific support needs, let's discuss them.
- **Adoption help.** Our [adoption partners](https://effect.website/adoption-partners) offer implementation, consulting, team extension, training, and commercial support.
