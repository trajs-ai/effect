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
