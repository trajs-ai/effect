/**
 * Acceptance coverage for the bulk-write path: 100,000 Appender rows must land
 * correctly, be visible after a flush, and keep their values.
 *
 * **Details**
 *
 * Throughput is machine-dependent, so the Appender-versus-prepared-`INSERT`
 * comparison lives in `benchmark/Throughput.bench.ts`, which reports both
 * numbers and is never a merge gate. A timing assertion here failed whenever
 * the coverage instrumentation or a loaded CI runner slowed the JavaScript
 * conversion loop, so this case asserts correctness only.
 *
 * @since 4.0.0
 */
import type { DuckDBConnection } from "@duckdb/node-api"
import { DuckdbAppender } from "@effect/sql-duckdb"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { withRawConnection } from "../utils/index.ts"

const ROWS = 100_000

const appendRows = Effect.fnUntraced(function*(connection: DuckDBConnection) {
  const appender = yield* DuckdbAppender.makeAppender(connection, "append_target")
  for (let row = 0; row < ROWS; row++) {
    yield* appender.append([row, `name-${row}`, row * 1.5, row % 2 === 0])
  }
  assert.strictEqual(yield* appender.flush, ROWS)
})

it.effect(
  "Appender writes 100,000 rows and keeps their values",
  () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        yield* Effect.promise(() =>
          connection.run(
            "create table append_target (id integer, name varchar, score double, flag boolean)"
          )
        )

        yield* appendRows(connection)

        const counts = yield* Effect.promise(async () =>
          (await connection.runAndReadAll(
            "select count(*) as appended from append_target"
          )).getRowObjectsJS()
        )
        assert.deepStrictEqual(counts, [{ appended: BigInt(ROWS) }])

        const sample = yield* Effect.promise(async () =>
          (await connection.runAndReadAll(
            "select id, name, score, flag from append_target where id in (0, 99999) order by id"
          )).getRowObjectsJS()
        )
        assert.deepStrictEqual(sample, [
          { id: 0, name: "name-0", score: 0, flag: true },
          { id: 99999, name: "name-99999", score: 149998.5, flag: false }
        ])
      })
    ),
  120_000
)
