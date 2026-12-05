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
