/**
 * Write-throughput harness for the three ways to load rows into DuckDB.
 *
 * **Details**
 *
 * This is a measurement harness, not a gate: results depend on the machine,
 * so CI runs it with `continue-on-error`. The numbers guide decisions such as
 * "should the Appender be exposed as a first-class API", and a regression is a
 * prompt to measure again, not a red build.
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

const ROWS = 1_000
const COLUMNS = 4

let instance: DuckDBInstance
let connection: DuckDBConnection
let directory: string
let multiRowInsert: { readonly sql: string; readonly params: Array<DuckDBValue> }

const rowValues = (row: number): ReadonlyArray<unknown> => [row, `name-${row}`, row * 1.5, row % 2 === 0]

beforeAll(async () => {
  instance = await DuckDBInstance.create(":memory:", { threads: "4" })
  connection = await instance.connect()
  directory = await mkdtemp(join(tmpdir(), "effect-duckdb-bench-"))

  for (const table of ["append_target", "insert_target", "copy_target"]) {
    await connection.run(`create table ${table} (id integer, name varchar, score double, flag boolean)`)
  }
  await connection.run(
    `insert into copy_target select range, 'name-' || range, range * 1.5, range % 2 = 0 from range(${ROWS})`
  )

  const placeholders = Array.from({ length: ROWS }, () => "(?, ?, ?, ?)").join(", ")
  multiRowInsert = {
    sql: `insert into insert_target values ${placeholders}`,
    params: Array.from({ length: ROWS }, (_, row) => rowValues(row)).flat() as Array<DuckDBValue>
  }
})

afterAll(async () => {
  connection.disconnectSync()
  instance.closeSync()
  await rm(directory, { recursive: true, force: true })
})

test("DuckDB write throughput", async ({ bench }) => {
  await bench("Appender: append 1,000 rows", async () => {
    const appender = await connection.createAppender("append_target")
    for (let row = 0; row < ROWS; row++) {
      const [id, name, score, flag] = rowValues(row)
      appender.appendInteger(id as number)
      appender.appendVarchar(name as string)
      appender.appendDouble(score as number)
      appender.appendBoolean(flag as boolean)
      appender.endRow()
    }
    appender.closeSync()
  }).run()

  await bench(`multi-row INSERT: ${ROWS} rows x ${COLUMNS} columns`, async () => {
    await connection.run(multiRowInsert.sql, multiRowInsert.params)
  }).run()

  await bench(`COPY TO CSV: ${ROWS} rows`, async () => {
    await connection.run(`copy copy_target to '${join(directory, "out.csv")}' (header)`)
  }).run()
})
