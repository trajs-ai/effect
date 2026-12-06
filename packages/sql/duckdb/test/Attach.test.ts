/**
 * Attaching a local DuckDB file and querying across catalogs.
 */
import { it } from "@effect/vitest"
import { Effect } from "effect"
import { assertRows, rawConnection, tempDatabase, withClient } from "./utils.ts"

it.effect("attaches another DuckDB file and reads and writes across catalogs", () =>
  Effect.gen(function*() {
    const other = yield* tempDatabase()
    yield* Effect.scoped(
      Effect.gen(function*() {
        const connection = yield* rawConnection(other.filename)
        yield* Effect.promise(() => connection.run("create table events (id integer, label varchar)"))
        yield* Effect.promise(() => connection.run("insert into events values (1, 'other-a'), (2, 'other-b')"))
      })
    )

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client`create table events (id integer, label varchar)`
          yield* client`insert into events values (${2}, ${"local-b"}), (${3}, ${"local-c"})`

          assertRows(
            yield* client`select l.id, o.label as other_label
              from events l join other.main.events o using (id) order by l.id`,
            [{ id: 2, other_label: "other-b" }],
            "one statement must resolve both catalogs"
          )

          yield* client`insert into other.main.events values (${4}, ${"other-d"})`
          assertRows(
            yield* client`select id, label from other.main.events order by id`,
            [{ id: 1, label: "other-a" }, { id: 2, label: "other-b" }, { id: 4, label: "other-d" }],
            "writes must reach the attached file"
          )
        }),
      { attach: [{ alias: "other", url: other.filename, type: "duckdb" }] }
    )
  }))
