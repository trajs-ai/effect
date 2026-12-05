import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

// Every example in this directory is a complete program: it opens its own
// database, runs to completion and releases everything when the scope closes.
// `test/docs/Examples.test.ts` imports `program` and runs it, and README.md
// embeds the same source.
export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    yield* sql`create table people (id integer primary key, name varchar, score double)`
    yield* sql`insert into people values (${1}, ${"Ada"}, ${9.5}), (${2}, ${"Bob"}, ${7.25})`

    // Row objects keyed by the select-list names.
    const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      select id, name from people order by id
    `

    // Positional rows, when the column names are not needed.
    const values = yield* sql`select id, score from people order by id`.values

    return { rows, values }
  })
)
