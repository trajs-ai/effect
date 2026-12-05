/**
 * End-to-end coverage for PostgreSQL and MySQL attachments.
 *
 * **Details**
 *
 * Both scanners are external services: the test suite starts no container and
 * carries no credentials. Point `DUCKDB_POSTGRES_URL` / `DUCKDB_MYSQL_URL` at a
 * live server to run the cases; without them the tests are skipped, and
 * `test/fixtures/external/docker-compose.yml` provides the endpoints used for
 * the measurements in `docs/REMOTE.md`.
 *
 * The cases cover what the remote follow-up asked for: DDL and DML through the
 * attachment, `alias.schema.table` addressing, parameter binding (unlike
 * Quack, the scanners accept it), and an `EXPLAIN` that shows the scan is
 * pushed down rather than materialized locally.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { assertRows, withClient } from "../utils/index.ts"

const postgresUrl = process.env["DUCKDB_POSTGRES_URL"]
const mysqlUrl = process.env["DUCKDB_MYSQL_URL"]

it.effect.skipIf(postgresUrl === undefined)(
  "reads, writes and pushes down through a PostgreSQL attachment",
  () =>
    withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client.unsafe("drop table if exists pg.public.remote_verify")
          yield* client.unsafe(
            "create table pg.public.remote_verify (id integer primary key, label varchar(32))"
          )
          yield* client`insert into pg.public.remote_verify values (${1}, ${"one"}), (${2}, ${"two"})`
          assertRows(
            yield* client`select id, label from pg.public.remote_verify order by id`,
            [{ id: 1, label: "one" }, { id: 2, label: "two" }],
            "template parameters and three-part names must work over PostgreSQL"
          )

          const plan = yield* client`explain select count(*) from pg.public.remote_verify`
          assert.include(JSON.stringify(plan).toUpperCase(), "POSTGRES")
        }),
      { attach: [{ alias: "pg", url: postgresUrl!, type: "postgres" }] }
    )
)

it.effect.skipIf(mysqlUrl === undefined)("reads, writes and pushes down through a MySQL attachment", () =>
  withClient(
    (client) =>
      Effect.gen(function*() {
        yield* client.unsafe("drop table if exists my.duckdb.remote_verify")
        yield* client.unsafe(
          "create table my.duckdb.remote_verify (id integer primary key, label varchar(32))"
        )
        yield* client`insert into my.duckdb.remote_verify values (${1}, ${"one"}), (${2}, ${"two"})`
        assertRows(
          yield* client`select id, label from my.duckdb.remote_verify order by id`,
          [{ id: 1, label: "one" }, { id: 2, label: "two" }],
          "template parameters and three-part names must work over MySQL"
        )

        const plan = yield* client`explain select count(*) from my.duckdb.remote_verify`
        assert.include(JSON.stringify(plan).toUpperCase(), "MYSQL")
      }),
    { attach: [{ alias: "my", url: mysqlUrl!, type: "mysql" }] }
  ))
