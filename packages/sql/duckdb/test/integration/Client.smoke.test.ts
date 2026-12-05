/**
 * Smoke test for the integration layer: a real in-memory and file-backed
 * database, loaded from a shared SQL fixture.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { assertRows, withClient, withFileClient } from "../utils/index.ts"

const fixtureSql = Effect.promise(() => readFile(join(import.meta.dirname, "../fixtures/basic.sql"), "utf8"))

it.effect("loads a SQL fixture into an in-memory database", () =>
  withClient((client) =>
    Effect.gen(function*() {
      // A fixture is a script, so it goes through the unprepared path by design.
      yield* client.unsafe(yield* fixtureSql).unprepared
      const rows = yield* client`select id, label from fixture_rows order by id`
      assertRows(rows, [
        { id: 1, label: "duck" },
        { id: 2, label: "goose" }
      ])
    })
  ))

it.effect("persists the same fixture to a temporary database file", () =>
  withFileClient((client, database) =>
    Effect.gen(function*() {
      // A fixture is a script, so it goes through the unprepared path by design.
      yield* client.unsafe(yield* fixtureSql).unprepared
      const rows = yield* client`select count(*) as count from fixture_rows`
      // COUNT(*) is BIGINT, which the Neo client represents as a bigint.
      assertRows(rows, [{ count: 2n }])
      // The file is owned by the fixture scope and removed after the test.
      assert.isTrue(database.filename.endsWith(".duckdb"))
    })
  ))
