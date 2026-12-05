/**
 * Acceptance coverage for the bulk-write path: 100,000 Appender rows must land
 * correctly and must be materially faster than one prepared `INSERT` per row.
 *
 * **Details**
 *
 * Throughput is machine-dependent, so the comparison is deliberately loose
 * (at least 5x). The numbers are reported through the assertion message and the
 * `benchmark/Throughput.bench.ts` harness, which is the authoritative
 * measurement; this test only guards against a regression that turns the
 * Appender into a per-row insertion loop.
 *
 * @since 4.0.0
 */
import type { DuckDBConnection } from "@duckdb/node-api"
import { DuckdbAppender } from "@effect/sql-duckdb"
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { withRawConnection } from "../utils/index.ts"

const ROWS = 100_000

const insertRowByRow = (connection: DuckDBConnection) =>
  Effect.promise(async () => {
    const prepared = await connection.prepare(
      "insert into single (id, name, score, flag) values (?, ?, ?, ?)"
    )
    try {
      for (let row = 0; row < ROWS; row++) {
        prepared.bindInteger(1, row)
        prepared.bindVarchar(2, `name-${row}`)
        prepared.bindDouble(3, row * 1.5)
        prepared.bindBoolean(4, row % 2 === 0)
        await prepared.run()
      }
    } finally {
      prepared.destroySync()
    }
  })

const appendRows = Effect.fnUntraced(function*(connection: DuckDBConnection) {
  const appender = yield* DuckdbAppender.makeAppender(connection, "append_target")
  for (let row = 0; row < ROWS; row++) {
    yield* appender.append([row, `name-${row}`, row * 1.5, row % 2 === 0])
  }
  assert.strictEqual(yield* appender.flush, ROWS)
})

it.effect(
  "Appender writes 100,000 rows faster than one prepared INSERT per row",
  () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        yield* Effect.promise(() =>
          connection.run(
            "create table append_target (id integer, name varchar, score double, flag boolean)"
          )
        )
        yield* Effect.promise(() =>
          connection.run("create table single (id integer, name varchar, score double, flag boolean)")
        )

        const startAppend = performance.now()
        yield* appendRows(connection)
        const appendMs = performance.now() - startAppend

        const startSingle = performance.now()
        yield* insertRowByRow(connection)
        const singleMs = performance.now() - startSingle

        const counts = yield* Effect.promise(async () =>
          (await connection.runAndReadAll(
            "select (select count(*) from append_target) as appended, (select count(*) from single) as single"
          )).getRowObjectsJS()
        )
        assert.deepStrictEqual(counts, [{ appended: BigInt(ROWS), single: BigInt(ROWS) }])

        const sample = yield* Effect.promise(async () =>
          (await connection.runAndReadAll(
            "select id, name, score, flag from append_target where id in (0, 99999) order by id"
          )).getRowObjectsJS()
        )
        assert.deepStrictEqual(sample, [
          { id: 0, name: "name-0", score: 0, flag: true },
          { id: 99999, name: "name-99999", score: 149998.5, flag: false }
        ])

        assert.isTrue(
          appendMs * 5 < singleMs,
          `expected the Appender (${Math.round(appendMs)}ms) to beat row-by-row INSERT (${
            Math.round(singleMs)
          }ms) by at least 5x`
        )
      })
    ),
  120_000
)
