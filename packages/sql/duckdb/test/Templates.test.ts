/**
 * Copyable templates for the three shapes of test this package uses.
 *
 * **Details**
 *
 * These are not business tests: each one exercises an already implemented
 * behavior so it stays green while demonstrating the layout subsequent tasks
 * should copy. See `docs/TESTING.md` for the checklist that goes with them.
 *
 * - unit: no database, compile or pure logic only.
 * - scoped: a database fixture acquired from the runner's scope.
 * - shared layer + property: one database shared by a suite, with generated
 *   input.
 *
 * @since 4.0.0
 */
import { DuckdbClient } from "@effect/sql-duckdb"
import { assert, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as Statement from "effect/sql/Statement"
import { makeCompiler } from "../src/internal/compiler.ts"
import { assertCompiled, assertRows, fileClient, memoryClientLayer } from "./utils.ts"

const compiler = makeCompiler()
const sql = Statement.make(Effect.void as never, compiler, [], undefined)

// TEMPLATE: unit case. Use when the behavior needs no database: SQL
// compilation, value conversion functions, message parsing.
it.effect("TEMPLATE unit: compiled SQL and binds", () =>
  Effect.sync(() => {
    assertCompiled(sql`select * from users where id = ${7}`, [
      "select * from users where id = ?",
      [7]
    ])
  }))

// TEMPLATE: scoped resource. `it.effect` owns the Scope, so yield the fixture
// directly and let the runner close connections and delete the temp directory.
it.effect("TEMPLATE scoped: file-backed client", () =>
  Effect.gen(function*() {
    const { client } = yield* fileClient()
    const rows = yield* client`select 1 as ok`
    assertRows(rows, [{ ok: 1 }])
  }))

// TEMPLATE: shared layer + property test. Use `buildPerTest: true` when the
// suite mutates shared tables; the default shares one in-memory database.
it.layer(memoryClientLayer())("TEMPLATE shared layer", (it) => {
  it.effect.prop(
    "TEMPLATE property: integer round-trip",
    { value: Schema.Int },
    ({ value }) =>
      Effect.gen(function*() {
        const client = yield* DuckdbClient.DuckdbClient
        const rows = yield* client`select ${value} as value`
        assert.strictEqual((rows as ReadonlyArray<{ value: number }>)[0].value, value)
      }),
    { arbitrary: { runs: 20, seed: "effect-sql-duckdb-integer-roundtrip" } }
  )
})
