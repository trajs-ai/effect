/**
 * Integration coverage for the Iceberg extension on the local filesystem.
 *
 * **Details**
 *
 * DuckDB 2.0.1 can create an Iceberg table with
 * `COPY ... TO <dir> (FORMAT iceberg)` and read it back with
 * `iceberg_scan(<dir>)`. The table is a real Iceberg v2 table: the extension
 * writes `metadata/*.metadata.json`, an Avro manifest list, an Avro manifest
 * and parquet data files, all relative to the target directory.
 *
 * `ATTACH ... (TYPE iceberg)` is a different code path: it needs a catalog
 * (REST, Glue, ...) and authorization, so it is not covered here. `COPY` only
 * creates a table; appending to an existing directory is rejected. The matrix
 * in `docs/REMOTE.md` records both limits.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { join } from "node:path"
import {
  assertRows,
  assertSqlError,
  rawQuery,
  sqlErrorCauseMessage,
  tempDatabase,
  withClient,
  withRawConnection
} from "../utils/index.ts"

it.effect("writes a local Iceberg table and reads it back on an independent connection", () =>
  Effect.gen(function*() {
    const temporary = yield* tempDatabase()
    const table = join(temporary.directory, "warehouse", "events")

    yield* withClient((client) =>
      Effect.gen(function*() {
        yield* client.unsafe(
          `COPY (select i::bigint as id, 'event-' || i::varchar as label from range(3) t(i))
            TO '${table}' (FORMAT iceberg)`
        )
        assertRows(
          yield* client`select id, label from iceberg_scan(${table}) order by id`,
          [
            { id: 0n, label: "event-0" },
            { id: 1n, label: "event-1" },
            { id: 2n, label: "event-2" }
          ],
          "iceberg_scan reads the table the same client just wrote"
        )
      })
    )

    // A fresh instance proves the metadata and data files are complete on disk.
    yield* withRawConnection((connection) =>
      Effect.gen(function*() {
        assertRows(
          yield* rawQuery(connection, `select count(*) as count from iceberg_scan('${table}')`),
          [{ count: 3n }],
          "a separate reader sees the committed metadata"
        )
      })
    )
  }))

it.effect("rejects a second COPY into an existing Iceberg table directory", () =>
  Effect.gen(function*() {
    const temporary = yield* tempDatabase()
    const table = join(temporary.directory, "warehouse", "events")

    yield* withClient((client) =>
      Effect.gen(function*() {
        yield* client.unsafe(`COPY (select 1::bigint as id) TO '${table}' (FORMAT iceberg)`)
        const error = yield* client.unsafe(`COPY (select 2::bigint as id) TO '${table}' (FORMAT iceberg)`).pipe(
          Effect.flip
        )
        assertSqlError(error, { reason: "ConnectionError", retryable: true })
        assert.include(sqlErrorCauseMessage(error), "only creates new tables")
      })
    )
  }))
