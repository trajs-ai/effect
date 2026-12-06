# Attached databases and catalogs

`DuckdbClientConfig.attach` mounts databases when the client starts. Each entry
runs one `ATTACH` statement after the instance opens and before the initial
ping, so the catalogs are ready for the first user statement and are visible on
every connection the client leases, including pooled strategies. The behavior
is pinned by `test/Attach.test.ts`.

## Configuration

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"

const layer = DuckdbClient.layer({
  filename: ":memory:",
  attach: [
    { alias: "analytics", url: "/data/analytics.duckdb", type: "duckdb" },
    {
      alias: "remote",
      url: "quack:127.0.0.1:9494",
      type: "quack",
      options: { token: process.env.QUACK_TOKEN! }
    }
  ]
})
```

| Field | Meaning |
| --- | --- |
| `alias` | Catalog name used in `catalog.schema.table` references. It is quoted as an identifier. |
| `url` | File path or connection string. It is passed to `ATTACH` as a string literal, so it cannot add SQL tokens. |
| `type` | Data-source type: `duckdb`, `sqlite`, `postgres`, `mysql`, `iceberg`, `delta` or `quack`. Required for remote schemes; without it DuckDB infers a scanner from the URL. |
| `options` | `ATTACH` options. Booleans become bare options (`read_only`), strings become quoted literals, numbers are emitted as-is. Option names must be plain identifiers. |

An invalid entry fails client construction with a `SqlError` whose message
names the alias, instead of opening the instance and failing later.

## Cross-catalog queries

An attached database is another catalog; use `alias.schema.table`. One
statement can join a local table and an attached one:

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as fs from "node:fs/promises"
import { tmpdir } from "node:os"
import * as path from "node:path"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => fs.mkdtemp(path.join(tmpdir(), "effect-duckdb-attach-"))),
      (created) => Effect.promise(() => fs.rm(created, { recursive: true, force: true }))
    )
    const analytics = path.join(directory, "analytics.duckdb")

    const sql = yield* DuckdbClient.make({
      filename: ":memory:",
      attach: [{ alias: "analytics", url: analytics, type: "duckdb" }]
    }).pipe(Effect.provide(Reactivity.layer))

    yield* sql`create table analytics.main.events (id integer, name varchar)`
    yield* sql`insert into analytics.main.events values (${1}, ${"signup"})`
    yield* sql`create table local_events (id integer, source varchar)`
    yield* sql`insert into local_events values (${1}, ${"web"})`

    // The local and attached catalogs are queryable in one statement.
    return yield* sql`
      select e.id, e.name, l.source
      from analytics.main.events e
      join local_events l using (id)
    `
  })
)
```

Writes through `alias.schema.table` reach the attached file. The attached
catalog is a normal DuckDB catalog, so DDL, `INSERT` and joins use the same
compiler, parameter binding and error classification as local statements.

## `CONNECT` is not configuration

`CONNECT '<uri>'` switches the current catalog of the connection that ran it,
and `DISCONNECT` switches it back. With a serialized connection or a pool that
state differs between leases, so the supported shape is `ATTACH ... AS alias`
plus fully qualified names. `CONNECT` still works through `sql.unsafe` if an
application needs it, but the client does not track the switch.

## Remote Quack servers

A Quack server is another catalog reached through `type: "quack"` and a token
option. The client does not add a separate remote layer: client construction,
connection leasing, spans and error classification are unchanged.

DuckDB `2.0.1` / `@duckdb/node-api` `2.0.1-r.1` rejects parameterized
statements over Quack (`Invalid Input Error: Values were not provided ...`),
and every template value becomes a `?` placeholder. Send remote statements
through `sql.unsafe` with inline values, or move the values into a local table
and join. This limitation is not covered by the package suite; re-check it when
the driver is upgraded.

Cancelling a statement with `connection.interrupt()` only stops local work; it
is not remote cancellation. DuckDB exposes `quack_cancel` as a server-side RPC
from a second connection. TLS and fingerprint pinning are engine `ATTACH`
options (`disable_ssl`, `ssl_fingerprint`) passed through `options`; the driver
does not configure a certificate store.

## Other engines

SQLite, PostgreSQL, MySQL, Iceberg and Delta use the same `attach` option and
the `type` field. DuckDB loads the required extension on demand, so the first
`ATTACH` may need network access to install it. Only the local DuckDB path is
covered by this package's tests; failures reported by the other engines are
classified with the same error rules and keep the engine's message.
