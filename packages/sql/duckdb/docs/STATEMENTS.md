# DuckDB statements

How `@effect/sql-duckdb` compiles a template, chooses between the prepared and
unprepared paths, streams a result, and releases the connection. Verified
against DuckDB 2.0.1 / `@duckdb/node-api` 2.0.1-r.1; the behavior is pinned by
`test/Statements.test.ts`, `test/Streaming.test.ts` and `test/Client.test.ts`.

## Compilation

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

The compiler is the shared `Statement.makeCompilerSqlite` plus DuckDB's
`updateValues` renderer: `sql.updateValues(rows, alias)` becomes
`(values (?,?)) AS "alias"("id","name")`. It reports the `sqlite` dialect name
on purpose, because DuckDB accepts SQLite's `?` placeholders, `RETURNING` and
`ON CONFLICT` shapes and the shared helpers (`sql.insert`, `sql.update`,
`sql.in`, `sql.onDialect`) then pick the branch that matches. As a consequence,
`sql.onDialect` and `sql.onDialectOrElse` take their `sqlite` branch; a helper
that emits SQLite-only syntax should be checked against DuckDB before use, and
`test/Statements.test.ts` pins the branch selection.

DuckDB infers a placeholder's type from its context, and the driver uses that
type when a JavaScript value needs one. Primitives (`number`, `boolean`,
`string`, `bigint`) bind directly; `Date` values bind to `DATE`, `TIMESTAMP`,
`TIMESTAMP_S`/`_MS`/`_NS` and `TIMESTAMPTZ`, either from the target column or
from an explicit cast such as `select ${date}::timestamp`. When DuckDB cannot
infer a type and the value needs one, the driver fails with a message naming the
parameter and suggesting a cast, instead of letting DuckDB report
`Cannot create values of type ANY`. The full encoding contract is in
[TYPES.md](./TYPES.md).

A compiled statement may contain exactly one SQL statement. Use
`sql.unsafe(script).unprepared` for a multi-statement script; unprepared
execution returns the last statement's result and only accepts a script without
parameters.

## Execution members

Every execution member of the underlying `Connection` is implemented:

| Effect                             | Returns                                                    |
| ---------------------------------- | ---------------------------------------------------------- |
| `sql\`...\``                       | row objects in the configured representation               |
| `sql\`...\`.values`                | row arrays, positionally matching the select list          |
| `sql\`...\`.raw`                   | the native `DuckDBResultReader`, which the caller must close |
| `sql\`...\`.stream`                | a lazy `Stream` of row objects, one native chunk at a time |
| `sql.unsafe(...).unprepared`       | row objects from an unprepared statement or script         |
| `sql.unsafe(...).valuesUnprepared` | row arrays from an unprepared statement                    |

The `.raw` reader is not managed by the client: read it and call `closeSync()`
when done, or use one of the row-returning members, which close it for you.

Results use the same `resultRepresentation` (`js`, `json` or `raw`) on every
path, including the stream. Column names are deduplicated the same way
DuckDB's own `deduplicatedColumnNames()` does it, for example `a, a:1`.

## Streaming

The statement's `.stream` accessor does not read the result before the first
pull. Each pull fetches one `DuckDBDataChunk` — 2,048 rows for a range scan —
converts those rows, and hands them downstream, so memory stays flat while
iterating a large result set. Downstream operators apply backpressure: rows are
only fetched as they are consumed.

A streaming result occupies its connection until it is read to the end or
destroyed. The driver closes it when the stream ends, when the consumer stops
early (`Stream.take`, `Stream.runHead`, ...), and when the enclosing scope is
closed; it calls `connection.interrupt()` first so the engine stops computing
rows nobody will read. After that the connection is immediately reusable — an
early stop never surfaces a `Resource In Use Error`, and the interrupt stays
visible as the `INTERRUPT Error` cause if the statement fails. Interrupting the
consuming fiber behaves the same way.

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    // `.stream` reads one native chunk (2,048 rows) per pull, so a large result
    // never has to fit in memory. `Stream.take` stops early and releases the
    // connection; the remaining rows are never computed.
    const firstThree = yield* sql<{ readonly id: number }>`select range as id from range(100000)`.stream.pipe(
      Stream.take(3),
      Stream.runCollect
    )

    // Consume the whole result when every row is needed.
    const count = yield* sql<{ readonly n: number }>`select count(*)::integer as n from range(100000)`.stream.pipe(
      Stream.runCount
    )

    return { firstThree: Array.from(firstThree), count }
  })
)
```

## Prepared and unprepared

The driver does not cache prepared statements. `prepare` is used per execution
when parameters are present, because DuckDB needs the placeholder types to
encode `Date`, array, struct and `BLOB` values; a cache would have to be
invalidated on schema changes and would pin statements per connection for no
measured gain. Each execution extracts the SQL once and prepares the single
statement from that same extraction — the driver does not parse or plan the
text a second time — and the statement is destroyed when the execution ends,
including on interruption. Statements without parameters, and text the engine
cannot extract, take the unprepared path. Observable behavior is identical on
both paths — same SQL text, bind order, result conversion and error mapping.
The one difference is intentional: `execute` rejects a multi-statement string,
while `executeUnprepared` accepts a parameterless script and returns the last
statement's result.

Questions about a specific execution member belong with the behavior tests:
`test/Statements.test.ts` for `?` and `$n` binds and the prepare-once
contract, and `test/Streaming.test.ts` for chunking, early stop and
interruption.

## Name transforms and spans

`DuckdbClientConfig` has three options for adapting statements to an
application's conventions and tracing:

- `transformQueryNames` renames identifiers before they are rendered. It
  applies to template statements (including `sql.insert` and `sql.update`),
  `client.insertQuery` (table, columns, `ON CONFLICT` targets and the
  `RETURNING` list) and the target table of `DuckdbCopy.copyFrom`.
- `transformResultNames` renames result columns after a row is read. It applies
  to template queries, unprepared statements, streams and the rows
  `insertQuery` returns for `RETURNING`.
- `spanAttributes` adds attributes to every statement span. The client already
  sets `db.system.name` (`"duckdb"`) and `db.namespace` (the filename); a key
  provided here overrides them.

The exceptions are deliberate. Neither transform rewrites text passed to
`sql.unsafe`, which is emitted verbatim and is the escape hatch for SQL the
compiler does not build. Calls made directly on `client.instance` bypass the
client's compiler, spans and connection strategy. `.values` returns positional
arrays, so result names do not apply, and `.raw` returns the driver's native
reader.

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

const program = Effect.gen(function*() {
  const sql = yield* DuckdbClient.make({
    filename: ":memory:",
    // Instances keep camelCase; statements address the snake_case columns.
    transformQueryNames: (name) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
    transformResultNames: (name) => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase()),
    spanAttributes: { "service.name": "reports" }
  })

  yield* sql`create table people (first_name varchar)`
  yield* sql`insert into people values (${"Ada"})`

  // The identifier segment renders as `"first_name"` in SQL, and the result
  // key is mapped back to `firstName`.
  return yield* sql<{ readonly firstName: string }>`select ${sql("firstName")} from ${sql("people")}`
}).pipe(Effect.scoped, Effect.provide(Reactivity.layer))
```
