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
