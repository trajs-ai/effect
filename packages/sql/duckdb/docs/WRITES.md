# DuckDB writes

There are three supported ways to get rows into DuckDB. Pick by batch size and
source:

| Method | API | Use when |
| --- | --- | --- |
| Prepared `INSERT` | `sql.insert(...)`, `client.insertQuery(...)` | Hundreds to a few thousand rows, or you need row-level SQL and `ON CONFLICT` / `RETURNING` |
| Appender | `client.withAppender(table, f)` | Tens of thousands of rows and up: the fastest in-process path, and the only bulk path that joins a `withTransaction` |
| `COPY ... FROM` | `DuckdbCopy.copyFrom(client, options)` | Loading CSV, Parquet or JSON files, including globs |

All three share the parameter and type contract in [TYPES.md](./TYPES.md), so a
`DATE`, `TIMESTAMP`, `DECIMAL`, `UUID`, `LIST`, `STRUCT` or `BLOB` value binds
the same way whichever entry point you pick. Every identifier is compiled
through the client's compiler, so `transformQueryNames` applies to
`insertQuery` exactly as it does to a template statement. The behavior is
pinned by `test/Writes.test.ts`.

## Bulk `INSERT`

`client.insertQuery` builds one multi-row statement and supports the DuckDB
bulk-insert shapes:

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

    // RETURNING takes column names; each one is quoted and compiled, and the
    // effect resolves to the returned rows.
    const returned = yield* sql.insertQuery<{ readonly id: number; readonly name: string }>({
      table: "people",
      values: [{ id: 4, name: "Linus", score: 8 }],
      returning: ["id", "name"]
    })

    return yield* sql`select id, name from people order by id`.pipe(
      Effect.map((rows) => ({ rows, returned }))
    )
  })
)
```

`DuckdbInsert.insertQuery(options)` returns the compiled `{ sql, params }` when
you need to embed the statement or inspect it. It accepts an optional
`Statement.Compiler` as its second argument; without one it uses the default
compiler and applies no name transform. Compilation failures such as an empty
`values`, a missing column or a `returning` name that tries to add SQL text are
rejected before any SQL reaches the engine.

## Appender

The appender buffers rows and commits them on `flush`. `client.withAppender`
is the supported entry point: it leases a connection from the client's
`connectionStrategy`, records a `duckdb.appender` span, and closes the appender
when the callback returns, fails or is interrupted.

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))
    yield* sql`create table people (id integer, name varchar)`

    // Rows are positional: index i is column i. `undefined` appends the column
    // default, `null` appends NULL. The appender flushes on close.
    const flushed = yield* sql.withAppender("people", (appender) =>
      Effect.gen(function*() {
        yield* appender.append([1, "Ada"])
        yield* appender.appendAll([[2, "Bob"], [3, "Grace"]])
        return yield* appender.flush
      }))

    const rows = yield* sql`select id, name from people order by id`
    return { flushed, rows }
  })
)
```

Inside `client.withTransaction` the appender uses the transaction's connection,
so the rows commit or roll back with the transaction:

```ts
const committed = yield* sql.withTransaction(
  sql.withAppender("people", (appender) => appender.append([4, "Linus"]))
)
```

Two constraints are worth planning for:

- **An unread streaming result blocks appends on the same connection.** The
  wrapper fails with `DuckdbAppenderError` reason `"OpenResult"` and tells you
  to drain or close the result.
- **A failed flush discards the rows buffered since the last successful
  flush.** The error carries `pendingRows` and `rowsLost: true`, so the loss is
  reported, never silent. Rows already flushed stay committed.

`appender.raw` and `appender.columnTypes` expose the native
`@duckdb/node-api` handles for driver features the wrapper does not cover.

## `COPY ... FROM`

`DuckdbCopy.copyFrom` treats the source path as a **bind parameter**, so a path
coming from user input cannot change the statement. The target table is
compiled as an identifier, so `transformQueryNames` applies. Format keywords
and option keys are validated, and string option values are escaped as SQL
literals:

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

`copyFrom` requires a `DuckdbClient`: the statement is DuckDB syntax, so a
generic `SqlClient` for another dialect is rejected at the type level and at
runtime. Omit `format` to let DuckDB infer it from the extension. `COPY TO` is
not wrapped: use `sql.unsafe("copy (select ...) to ? (format parquet)", [path])`,
which also binds the destination path.
