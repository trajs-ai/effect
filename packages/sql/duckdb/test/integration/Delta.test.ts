/**
 * Integration coverage for the Delta Lake extension on the local filesystem.
 *
 * **Details**
 *
 * DuckDB 2.0.1 ships the `delta` extension, which attaches a directory
 * containing a `_delta_log`. The table format itself is written by the test
 * (parquet data file plus one log commit), so the fixture does not depend on
 * Spark, `deltalake` or the network beyond the one-time extension download.
 *
 * Two facts are pinned: an attached Delta catalog is readable with the
 * `catalog.schema.table` contract every other attachment follows, and `INSERT`
 * through the attachment commits a new Delta log entry that an independent
 * reader sees. Object storage and a metastore are out of scope here; see
 * `docs/REMOTE.md` for the measured matrix.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import type * as Scope from "effect/Scope"
import type { SqlError } from "effect/sql/SqlError"
import { mkdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  assertRows,
  rawConnection,
  rawExec,
  rawQuery,
  tempDatabase,
  withClient,
  withRawConnection
} from "../utils/index.ts"

const DELTA_TABLE_ID = "6d1c2a84-3f5b-4d0f-9e1a-2b7c8d9e0f11"

const schemaString = JSON.stringify({
  type: "struct",
  fields: [
    { name: "id", type: "long", nullable: true, metadata: {} },
    { name: "name", type: "string", nullable: true, metadata: {} }
  ]
})

/**
 * Writes the smallest valid Delta table: one parquet file and the matching
 * `_delta_log/00000000000000000000.json` commit.
 */
const createDeltaTable = (directory: string): Effect.Effect<void, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    yield* Effect.sync(() => mkdirSync(directory, { recursive: true }))
    const connection = yield* rawConnection()
    yield* rawExec(
      connection,
      `COPY (select i::bigint as id, 'v' || i::varchar as name from range(3) t(i))
        TO '${directory}/part-00000.parquet' (FORMAT parquet)`
    )

    yield* Effect.sync(() => {
      mkdirSync(join(directory, "_delta_log"), { recursive: true })
      const size = statSync(join(directory, "part-00000.parquet")).size
      const now = Date.now()
      const log = [
        JSON.stringify({ protocol: { minReaderVersion: 1, minWriterVersion: 2 } }),
        JSON.stringify({
          metaData: {
            id: DELTA_TABLE_ID,
            format: { provider: "parquet", options: {} },
            schemaString,
            partitionColumns: [],
            configuration: {},
            createdTime: now
          }
        }),
        JSON.stringify({
          add: {
            path: "part-00000.parquet",
            partitionValues: {},
            size,
            modificationTime: now,
            dataChange: true
          }
        })
      ].join("\n") + "\n"
      writeFileSync(join(directory, "_delta_log", "00000000000000000000.json"), log)
    })
  })

it.effect("attaches a local Delta table, reads it and appends through the attachment", () =>
  Effect.gen(function*() {
    const temporary = yield* tempDatabase()
    const table = join(temporary.directory, "delta")
    yield* createDeltaTable(table)

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          assertRows(
            yield* client`select id, name from delta.main.delta order by id`,
            [{ id: 0n, name: "v0" }, { id: 1n, name: "v1" }, { id: 2n, name: "v2" }],
            "a Delta catalog is read through alias.main.table"
          )

          yield* client`insert into delta.main.delta values (${9n}, ${"nine"})`
        }),
      { attach: [{ alias: "delta", url: table, type: "delta" }] }
    )

    // A new instance reads the directory from scratch: the write must have
    // committed a Delta log entry, not stayed in the writer's memory.
    yield* withRawConnection((connection) =>
      Effect.gen(function*() {
        assertRows(
          yield* rawQuery(connection, `select id, name from delta_scan('${table}') order by id`),
          [
            { id: 0n, name: "v0" },
            { id: 1n, name: "v1" },
            { id: 2n, name: "v2" },
            { id: 9n, name: "nine" }
          ],
          "an independent reader must see the appended row"
        )
        const log = yield* Effect.promise(async () => {
          const { readdir } = await import("node:fs/promises")
          return readdir(join(table, "_delta_log"))
        })
        assert.deepStrictEqual(log.sort(), [
          "00000000000000000000.json",
          "00000000000000000001.json"
        ])
      })
    )
  }))

it.effect("rejects a malformed Delta log as a SqlError", () =>
  Effect.gen(function*() {
    const temporary = yield* tempDatabase()
    const table = join(temporary.directory, "broken")
    yield* Effect.sync(() => {
      mkdirSync(join(table, "_delta_log"), { recursive: true })
      writeFileSync(join(table, "_delta_log", "00000000000000000000.json"), "{not json}\n")
    })

    const error = yield* withClient(
      (client) => Effect.asVoid(client`select * from broken.main.broken`),
      { attach: [{ alias: "broken", url: table, type: "delta" }] }
    ).pipe(Effect.flip)
    assert.strictEqual(error._tag, "SqlError")
  }))
