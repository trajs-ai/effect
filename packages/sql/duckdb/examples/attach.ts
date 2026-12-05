import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(path.join(tmpdir(), "effect-duckdb-attach-"))),
      (created) => Effect.promise(() => fs.rm(created, { recursive: true, force: true }))
    )
    const analytics = path.join(directory, "analytics.duckdb")

    // `attach` runs once when the client starts, before the first statement,
    // and every leased connection sees the catalog. Use `catalog.schema.table`
    // names to reach it; a remote Quack server uses the same shape.
    const sql = yield* DuckdbClient.make({
      filename: ":memory:",
      attach: [{ alias: "analytics", url: analytics, type: "duckdb" }]
    }).pipe(Effect.provide(Reactivity.layer))

    yield* sql`create table analytics.main.events (id integer, name varchar)`
    yield* sql`insert into analytics.main.events values (${1}, ${"signup"})`
    yield* sql`create table local_events (id integer, source varchar)`
    yield* sql`insert into local_events values (${1}, ${"web"})`

    // The local and attached catalogs are queryable in one statement.
    return yield* sql`
      select e.id, e.name, l.source
      from analytics.main.events e
      join local_events l using (id)
    `
  })
)
