/**
 * Write-throughput harness for the four ways to load rows into DuckDB.
 *
 * **Details**
 *
 * This is a measurement harness, not a gate: results depend on the machine,
 * so CI runs it with `continue-on-error`. The numbers guide the selection
 * advice in `README.md` ("Batch writes"), and a regression is a prompt to
 * measure again, not a red build.
 *
 * The Appender and the prepared-insert loop write 100,000 rows, the size used
 * by the acceptance criterion. Multi-row `INSERT` runs in batches of 1,000
 * because one statement with 100,000 tuples exceeds DuckDB's parser limits in
 * practice and is not a realistic shape.
 *
 * The Appender-versus-prepared-`INSERT` ratio is judged from these two reported
 * numbers; the correctness suite no longer asserts a timing bound, because a
 * loaded runner or coverage instrumentation changes the ratio without changing
 * the driver.
 *
 * Run with `pnpm bench:duckdb` from the repository root.
 *
 * @since 4.0.0
 */
import { type DuckDBConnection, DuckDBInstance, type DuckDBValue } from "@duckdb/node-api"
import { afterAll, beforeAll, test } from "@effect/vitest"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROWS = 100_000
const BATCH = 1_000
const COLUMNS = 4

let instance: DuckDBInstance
let connection: DuckDBConnection
let directory: string
let multiRowInsert: { readonly sql: string; readonly params: Array<DuckDBValue> }

const rowValues = (row: number): ReadonlyArray<unknown> => [row, `name-${row}`, row * 1.5, row % 2 === 0]

const memory = () => {
  const usage = process.memoryUsage()
  return `rss ${Math.round(usage.rss / 1024 / 1024)} MiB, heapUsed ${Math.round(usage.heapUsed / 1024 / 1024)} MiB`
}

beforeAll(async () => {
  instance = await DuckDBInstance.create(":memory:", { threads: "4" })
  connection = await instance.connect()
  directory = await mkdtemp(join(tmpdir(), "effect-duckdb-bench-"))

  for (const table of ["append_target", "insert_target", "single_target", "copy_target"]) {
    await connection.run(`create table ${table} (id integer, name varchar, score double, flag boolean)`)
  }
  await connection.run(
    `insert into copy_target select range, 'name-' || range, range * 1.5, range % 2 = 0 from range(${ROWS})`
  )

  const placeholders = Array.from({ length: BATCH }, () => "(?, ?, ?, ?)").join(", ")
  multiRowInsert = {
    sql: `insert into insert_target values ${placeholders}`,
    params: Array.from({ length: BATCH }, (_, row) => rowValues(row)).flat() as Array<DuckDBValue>
  }
})

afterAll(async () => {
  connection.disconnectSync()
  instance.closeSync()
  await rm(directory, { recursive: true, force: true })
})

test("DuckDB write throughput", async ({ bench }) => {
  await bench(`Appender: ${ROWS} rows`, async () => {
    const appender = await connection.createAppender("append_target")
    for (let row = 0; row < ROWS; row++) {
      const [id, name, score, flag] = rowValues(row)
      appender.appendInteger(id as number)
      appender.appendVarchar(name as string)
      appender.appendDouble(score as number)
      appender.appendBoolean(flag as boolean)
      appender.endRow()
    }
    appender.flushSync()
    appender.closeSync()
  }).run()

  await bench(
    `multi-row INSERT: ${BATCH} rows x ${COLUMNS} columns`,
    async () => {
      await connection.run(multiRowInsert.sql, multiRowInsert.params)
    }
  ).run()

  await bench(`COPY TO CSV: ${ROWS} rows`, async () => {
    await connection.run(`copy copy_target to '${join(directory, "out.csv")}' (header)`)
  }).run()
})

test("prepared INSERT per row: one 100,000-row pass", async () => {
  const start = performance.now()
  const prepared = await connection.prepare(
    "insert into single_target values (?, ?, ?, ?)"
  )
  try {
    for (let row = 0; row < ROWS; row++) {
      const [id, name, score, flag] = rowValues(row)
      prepared.bindInteger(1, id as number)
      prepared.bindVarchar(2, name as string)
      prepared.bindDouble(3, score as number)
      prepared.bindBoolean(4, flag as boolean)
      await prepared.run()
    }
  } finally {
    prepared.destroySync()
  }
  const elapsed = performance.now() - start
  console.log(
    `prepared INSERT per row: ${ROWS} rows in ${Math.round(elapsed)}ms (${Math.round(ROWS / (elapsed / 1000))} rows/s)`
  )
})

test("Appender memory footprint for 100,000 rows", async () => {
  console.log(`before appender: ${memory()}`)
  const appender = await connection.createAppender("append_target")
  for (let row = 0; row < ROWS; row++) {
    const [id, name, score, flag] = rowValues(row)
    appender.appendInteger(id as number)
    appender.appendVarchar(name as string)
    appender.appendDouble(score as number)
    appender.appendBoolean(flag as boolean)
    appender.endRow()
  }
  appender.flushSync()
  appender.closeSync()
  console.log(`after appender: ${memory()}`)
})
