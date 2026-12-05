import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    yield* sql`create table account (id integer primary key, balance integer check (balance >= 0))`
    yield* sql`insert into account values (${1}, ${100}), (${2}, ${0})`

    // BEGIN / COMMIT. A nested `withTransaction` joins the open transaction,
    // because DuckDB has no SAVEPOINT.
    yield* sql.withTransaction(
      Effect.gen(function*() {
        yield* sql`update account set balance = balance - ${10} where id = ${1}`
        yield* sql`update account set balance = balance + ${10} where id = ${2}`
      })
    )

    // A failing body rolls the whole transaction back. Catch it outside
    // `withTransaction`: DuckDB aborts the transaction on the first error, so
    // the body cannot recover in place.
    const secondTransfer = yield* sql.withTransaction(
      Effect.gen(function*() {
        yield* sql`update account set balance = balance - ${1000} where id = ${1}`
        yield* sql`update account set balance = balance + ${1000} where id = ${2}`
      })
    ).pipe(Effect.catchTag("SqlError", () => Effect.succeed("rolled back")))

    const balances = yield* sql`select id, balance from account order by id`
    return { secondTransfer, balances }
  })
)
