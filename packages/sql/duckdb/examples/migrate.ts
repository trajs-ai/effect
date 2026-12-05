import { DuckdbClient, DuckdbMigrator } from "@effect/sql-duckdb"
import { Effect, Path } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"

// Migrations are effects keyed by `<id>_<name>` and run once, in numeric id
// order. A real application keeps each migration in its own file and loads
// them with `DuckdbMigrator.fromFileSystem`.
const loader = DuckdbMigrator.fromRecord({
  "0001_create_people": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`create table people (id integer primary key, name varchar)`
  }),
  "0002_seed_people": Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    yield* sql`insert into people values (${1}, ${"Ada"}), (${2}, ${"Bob"})`
  })
})

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    const applied = yield* DuckdbMigrator.run({ loader }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provide(Path.layer)
    )

    // A second run is a no-op: applied migrations are recorded and skipped.
    const rerun = yield* DuckdbMigrator.run({ loader }).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provide(Path.layer)
    )

    const rows = yield* sql`select id, name from people order by id`
    return { applied, rerun, rows }
  })
)
