# DuckDB statements

How `@effect/sql-duckdb` compiles a template, chooses between the prepared and
unprepared paths, streams a result, and releases the connection. Verified
against DuckDB 2.0.1 / `@duckdb/node-api` 2.0.1-r.1; the behavior is pinned by
`test/unit/Compiler.test.ts`, `test/integration/PreparedStatements.test.ts` and
`test/integration/Streaming.test.ts`.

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
`test/unit/Compiler.test.ts` pins the branch selection.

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
| `sql\`...\`.raw`                   | the native `DuckDBResultReader`                            |
| `sql\`...\`.stream`                | a lazy `Stream` of row objects, one native chunk at a time |
| `sql.unsafe(...).unprepared`       | row objects from an unprepared statement or script         |
| `sql.unsafe(...).valuesUnprepared` | row arrays from an unprepared statement                    |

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

<!-- example: examples/stream.ts -->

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
`test/integration/Parameters.test.ts` for `?` and `$n` binds,
`test/integration/PreparedStatements.test.ts` for the prepare-once contract,
and `test/integration/Streaming.test.ts` for chunking, early stop and
interruption.
