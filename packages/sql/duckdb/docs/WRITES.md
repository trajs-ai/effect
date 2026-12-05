# DuckDB writes

There are four ways to get rows into DuckDB, and they are not interchangeable.
Pick by batch size and source:

| Method              | API                                          | Use when                                                      |
| ------------------- | -------------------------------------------- | ------------------------------------------------------------- |
| `INSERT ... VALUES` | `sql.insert(...)`, `client.insertQuery(...)` | Hundreds to a few thousand rows, or you need row-level SQL    |
| Prepared `INSERT`   | `sql.insert(...)` in a transaction or loop   | Repeated small writes on one connection; moderate batches     |
| Appender            | `DuckdbAppender.fromInstance(...)`           | Tens of thousands of rows and up: the fastest in-process path |
| `COPY ... FROM`     | `DuckdbCopy.copyFrom(client, ...)`           | Loading CSV, Parquet or JSON files, including globs           |

The paths share the parameter and type contract in [TYPES.md](./TYPES.md), so a
`DATE`, `TIMESTAMP`, `DECIMAL`, `UUID`, `LIST`, `STRUCT` or `BLOB` value binds
the same way whichever entry point you pick. Behavior is pinned by
`test/integration/Insert.test.ts`, `test/integration/Appender.test.ts` and
`test/integration/Copy.test.ts`.

## Bulk `INSERT`

`client.insertQuery` builds one multi-row statement and supports the DuckDB
bulk-insert shapes:

<!-- example: examples/bulk-insert.ts -->

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))
    yield* sql`create table people (id integer primary key, name varchar, score double)`

    // Multi-row VALUES, in the row-major bind order the compiler emits.
    yield* sql.insertQuery({
      table: "people",
      values: [{ id: 1, name: "Ada", score: 9.5 }, { id: 2, name: "Bob", score: 7.25 }]
    })

    // INSERT ... BY NAME: matches columns by name, fills omitted columns with NULL.
    yield* sql.insertQuery({
      table: "people",
      byName: true,
      values: [{ name: "Grace", id: 3 }]
    })

    // INSERT OR IGNORE / INSERT OR REPLACE.
    yield* sql.insertQuery({ table: "people", values: [{ id: 1, name: "ignored", score: 0 }], or: "ignore" })
    yield* sql.insertQuery({ table: "people", values: [{ id: 1, name: "Ada Lovelace", score: 9.5 }], or: "replace" })

    // ON CONFLICT DO NOTHING / DO UPDATE. `set` values are bound after the rows.
    yield* sql.insertQuery({
      table: "people",
      values: [{ id: 2, name: "Bob" }],
      onConflict: { action: "update", columns: ["id"], set: { name: "Bob Builder" } }
    })

    // RETURNING is appended verbatim; the effect resolves to the returned rows.
    const returned = yield* sql.insertQuery<{ readonly id: number; readonly name: string }>({
      table: "people",
      values: [{ id: 4, name: "Linus", score: 8 }],
      returning: "id, name"
    })

    return yield* sql`select id, name from people order by id`.pipe(
      Effect.map((rows) => ({ rows, returned }))
    )
  })
)
```

`DuckdbInsert.insertQuery(options)` returns the compiled `{ sql, params }` when
you need to embed the statement or inspect it. Every value is a bind
parameter, so `DATE`, `TIMESTAMP`, `DECIMAL`, `UUID`, `LIST` and `STRUCT` use
the same encoding contract as the rest of the package.

## Appender

The Appender buffers rows and commits them on `flush`; it is the fastest path
and the benchmark in `benchmark/Throughput.bench.ts` measures it against a
prepared `INSERT` per row at 100,000 rows. The wrapper is scoped, so the
appender and its dedicated connection close even when the effect fails:

<!-- example: examples/appender.ts -->

```ts
import { DuckdbAppender, DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))
    yield* sql`create table people (id integer, name varchar)`

    // The Appender is scoped: it opens a dedicated connection and flushes when
    // the scope closes, even if the effect fails. Rows are positional;
    // `undefined` appends the column default and `null` appends NULL.
    const appender = yield* DuckdbAppender.fromInstance(sql.instance, "people")
    yield* appender.append([1, "Ada"])
    yield* appender.appendAll([[2, "Bob"], [3, "Grace"]])
    const flushed = yield* appender.flush

    const rows = yield* sql`select id, name from people order by id`
    return { flushed, rows }
  })
)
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
`withAppender(connection, table, f)` is the callback form and closes the
appender as soon as `f` returns. `appendAll(rows)` appends a batch and returns
how many rows it accepted.

## `COPY ... FROM`

`DuckdbCopy.copyFrom` treats the source path as a **bind parameter**, so a path
coming from user input cannot change the statement. Format keywords and option
keys are validated, and string option values are escaped as SQL literals:

<!-- example: examples/copy.ts -->

```ts
import { DuckdbClient, DuckdbCopy } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(path.join(tmpdir(), "effect-duckdb-copy-"))),
      (created) => Effect.promise(() => fs.rm(created, { recursive: true, force: true }))
    )
    const file = path.join(directory, "people.csv")
    yield* Effect.promise(() => fs.writeFile(file, "id,name\n1,Ada\n2,Bob\n"))

    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))
    yield* sql`create table people (id integer, name varchar)`

    // `from` is a bind parameter, so a path from user input cannot change the
    // statement. Option keys are validated; string values are escaped literals.
    yield* DuckdbCopy.copyFrom(sql, { table: "people", from: file, format: "csv", header: true })

    return yield* sql`select id, name from people order by id`
  })
)
```

Omit `format` to let DuckDB infer it from the extension. `COPY TO` is not
wrapped: use `sql.unsafe("copy (select ...) to ? (format parquet)", [path])`,
which also binds the destination path.
