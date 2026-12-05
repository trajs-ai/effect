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
