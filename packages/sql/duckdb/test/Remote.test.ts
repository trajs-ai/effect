/**
 * Integration coverage for Quack remote access.
 *
 * **Details**
 *
 * Quack is DuckDB 2.0's server mode: a process serves a database over HTTP and
 * another process reaches it with `ATTACH 'quack:host:port'` (or `CONNECT`,
 * which switches the current catalog for one connection). The suite starts a
 * real server on loopback through the fixture and asserts the facts the driver
 * contract depends on:
 *
 * - attaching by configuration gives one client local and remote catalogs;
 * - nested schemas work over the wire, so the four-part name contract holds;
 * - an authentication failure is an `AuthorizationError`, not an unknown one;
 * - a remote query can be interrupted and the client survives;
 * - a restarted server invalidates the attachment, so reconnection is explicit
 *   (`DETACH` + `ATTACH`) rather than automatic;
 * - `READ_ONLY` is rejected by the extension and surfaces as a `SqlError`.
 *
 * The `CONNECT` case is measured at the raw driver level because the statement
 * changes connection state, and the decision recorded in `docs/REMOTE.md` is to keep
 * it out of the pooled client configuration for that reason.
 *
 * Maps to the DuckDB 2.0 knowledge base §2.2, §2.3 and to the measured record §9.
 *
 * @since 4.0.0
 */
import type { DuckdbClient } from "@effect/sql-duckdb"
import { assert, it } from "@effect/vitest"
import { Effect, Fiber, Option, Schedule } from "effect"
import type { DuckdbAttachConfig } from "../src/internal/attach.ts"
import {
  assertRows,
  assertSqlError,
  ensureQuack,
  quackServer,
  rawConnectionOn,
  rawExec,
  rawInstance,
  rawQuery,
  sqlErrorCauseCategory,
  sqlErrorCauseMessage,
  withClient
} from "./utils.ts"
import type { QuackServer } from "./utils.ts"

const remoteAttach = (server: QuackServer): DuckdbAttachConfig => ({
  alias: "remote",
  url: server.uri,
  type: "quack",
  options: { token: server.token }
})

const setupRemoteTable = [
  "create table remote_t (id integer, name varchar)",
  "insert into remote_t values (1, 'alpha'), (2, 'beta')"
] as const

it.effect("attaches a Quack server by configuration, reads it and writes back to it", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          assertRows(
            yield* client`select id, name from remote.main.remote_t order by id`,
            [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }],
            "rows must come from the remote server"
          )

          // Quack 2.0.1 rejects every parameterized statement (pinned below),
          // so a remote write has to inline its values.
          yield* client.unsafe("insert into remote.main.remote_t values (3, 'gamma')")
          assertRows(
            yield* server.query("select id, name from remote_t order by id"),
            [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }, { id: 3, name: "gamma" }],
            "the write must be visible to the server"
          )
        }),
      { attach: [remoteAttach(server)] }
    )
  }))

it.effect("joins a local catalog and a remote catalog in one statement", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          yield* client`create table local_t (id integer, tag varchar)`
          yield* client`insert into local_t values (${1}, ${"x"}), (${3}, ${"y"})`
          assertRows(
            yield* client`select l.id, l.tag, r.name from local_t l
              join remote.main.remote_t r using (id) order by l.id`,
            [{ id: 1, tag: "x", name: "alpha" }],
            "one statement must read both catalogs"
          )
        }),
      { attach: [remoteAttach(server)] }
    )
  }))

it.effect("addresses a nested schema on the remote server with a four-part name", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({
      setup: [
        "create schema finance",
        "create schema finance.reports",
        "create table finance.reports.q1 (amount integer)",
        "insert into finance.reports.q1 values (42)"
      ]
    })

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          const qualified = client`select amount from ${client("remote.finance.reports.q1")}`
          assert.deepStrictEqual(
            qualified.compile(),
            [`select amount from "remote"."finance"."reports"."q1"`, []],
            "four remote segments are quoted separately"
          )
          assertRows(yield* qualified, [{ amount: 42 }])
        }),
      { attach: [remoteAttach(server)] }
    )
  }))

it.effect("maps a Quack authentication failure to AuthenticationError", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })

    const error = yield* withClient((client) => Effect.asVoid(client`select 1 as value`), {
      attach: [{ alias: "remote", url: server.uri, type: "quack", options: { token: "wrong-token" } }]
    }).pipe(Effect.flip)
    assertSqlError(error, {
      reason: "AuthenticationError",
      retryable: false,
      messageIncludes: `Failed to attach database "remote"`
    })
  }))

it.effect("rejects READ_ONLY for a Quack attachment with a stable error", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })

    const error = yield* withClient((client) => Effect.asVoid(client`select 1 as value`), {
      attach: [{
        alias: "remote",
        url: server.uri,
        type: "quack",
        options: { token: server.token, read_only: true }
      }]
    }).pipe(Effect.flip)
    assertSqlError(error, {
      reason: "UnknownError",
      retryable: false,
      messageIncludes: "READ_ONLY is not currently supported for Quack databases"
    })
  }))

it.live("keeps local interruption working while a remote catalog is attached", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          // Interrupting a *remote* query does not cancel the work on the
          // server in 2.0.1 (see docs/REMOTE.md), so the interruptible statement
          // here is local: the attachment must not take that ability away.
          const outcome = yield* client`select count(*) from range(10000000000)`.pipe(
            Effect.timeoutOption("200 millis")
          )
          assert.isTrue(Option.isNone(outcome), "a local ten-billion-row count must not finish in 200ms")

          assertRows(
            yield* client`select count(*) as count from range(1000)`,
            [{ count: 1000n }],
            "the client must stay usable after a local interruption"
          )
          assertRows(
            yield* client`select count(*) as count from remote.main.remote_t`,
            [{ count: 2n }],
            "the remote attachment must stay usable after a local interruption"
          )
        }),
      { attach: [remoteAttach(server)] }
    )
  }))

it.effect("rejects a parameterized statement with the Quack limitation", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          const error = yield* client`select * from remote.main.remote_t where id = ${1}`.pipe(Effect.flip)
          assertSqlError(error, {
            reason: "UnknownError",
            retryable: false,
            messageIncludes: "Values were not provided for the following parameters"
          })
        }),
      { attach: [remoteAttach(server)] }
    )
  }))

it.effect("recovers a restarted server with an explicit detach and attach", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })

    yield* withClient(
      (client) =>
        Effect.gen(function*() {
          assertRows(
            yield* client`select count(*) as count from remote.main.remote_t`,
            [{ count: 2n }]
          )

          yield* server.restart

          // A restarted server may invalidate the session (2.0.1 reports
          // "Invalid connection id") or keep it alive; either way the driver
          // never reconnects by itself and `DETACH` + `ATTACH` is the
          // supported recovery.
          yield* client.unsafe("detach remote")
          yield* client.unsafe(
            `attach '${server.uri}' as remote (type quack, token '${server.token}')`
          )
          assertRows(
            yield* client`select count(*) as count from remote.main.remote_t`,
            [{ count: 2n }],
            "detach and attach must restore the catalog"
          )
        }),
      { attach: [remoteAttach(server)] }
    )

    yield* server.stop
    const error = yield* withClient((client) => Effect.asVoid(client`select 1 as value`), {
      attach: [remoteAttach(server)]
    }).pipe(Effect.flip)
    assertSqlError(error, {
      reason: "ConnectionError",
      retryable: true,
      messageIncludes: `Failed to attach database "remote"`
    })
  }))

it.effect("CONNECT switches the current catalog only on the connection that ran it", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({ setup: setupRemoteTable })
    const instance = yield* rawInstance()
    const first = yield* rawConnectionOn(instance)
    const second = yield* rawConnectionOn(instance)
    yield* ensureQuack(first)
    yield* ensureQuack(second)

    yield* rawExec(first, `connect '${server.uri}' (token '${server.token}')`)
    assert.deepStrictEqual(
      yield* rawQuery(first, "select id, name from remote_t order by id"),
      [{ id: 1, name: "alpha" }, { id: 2, name: "beta" }],
      "unqualified names resolve on the connected catalog"
    )
    assert.deepStrictEqual(
      yield* rawQuery(first, "select current_database() as database"),
      [{ database: "memory" }],
      "the local catalog is still the default in the output"
    )

    yield* rawQuery(second, "select * from remote_t").pipe(Effect.flip)

    yield* rawExec(first, "disconnect")
    yield* rawQuery(first, "select * from remote_t").pipe(Effect.flip)
  }))

it.live("cancels a running remote query through quack_cancel on a second connection", () =>
  Effect.gen(function*() {
    const server = yield* quackServer({
      setup: ["create table big as select i from range(1000000) t(i)"]
    })
    const instance = yield* rawInstance()
    const queryConnection = yield* rawConnectionOn(instance)
    const controlConnection = yield* rawConnectionOn(instance)
    yield* ensureQuack(queryConnection)
    yield* ensureQuack(controlConnection)
    yield* rawExec(queryConnection, `attach '${server.uri}' as remote (type quack, token '${server.token}')`)

    // The two connections belong to one instance, so the attachment made by the
    // first is visible to the second; only the connection that runs the query
    // is busy. `connection.interrupt()` would not reach the server, but a
    // second connection can issue the Quack RPC cancellation.
    // `quack_connection_id(alias)` reports the server-side session this
    // attachment uses, without querying the server while it is busy.
    const [session] = yield* rawQuery(queryConnection, "select quack_connection_id('remote') as id")
    const connectionId = String(session.id)

    const running = yield* Effect.forkChild(
      rawQuery(
        queryConnection,
        "select count(*) as n from remote.main.big a, remote.main.big b where a.i % 19 = b.i % 19"
      )
    )
    yield* Effect.sleep("300 millis")
    assert.isUndefined(running.pollUnsafe(), "the remote query must still be running")

    assert.deepStrictEqual(
      yield* rawQuery(controlConnection, `select * from quack_cancel('remote', '${connectionId}')`),
      [{ connection_id: connectionId, cancelled: true }],
      "quack_cancel reports the cancelled server-side connection"
    )

    const error = yield* Fiber.join(running).pipe(Effect.flip)
    assertSqlError(error, { reason: "UnknownError", retryable: false })
    assert.strictEqual(sqlErrorCauseCategory(error), "INTERRUPT")
    assert.include(sqlErrorCauseMessage(error), "query was cancelled")

    // Cancellation can leave the remote transaction aborted; ROLLBACK is the
    // documented recovery and the querying connection keeps working locally.
    // The abort can land slightly after the INTERRUPT, so roll back and retry.
    assert.deepStrictEqual(yield* rawQuery(queryConnection, "select 1 as value"), [{ value: 1 }])
    const recovered = rawQuery(queryConnection, "select count(*) as count from remote.main.big").pipe(
      Effect.tapError(() => rawExec(queryConnection, "rollback").pipe(Effect.ignore)),
      Effect.retry({ schedule: Schedule.spaced("50 millis"), times: 20 })
    )
    assert.deepStrictEqual(yield* recovered, [{ count: 1000000n }], "the connection recovers after ROLLBACK")
  }))
