# Remote and multi-database access

This document records what was **measured** on 2026-12-05 against DuckDB
`v2.0.1` with `@duckdb/node-api` `2.0.1-r.1` (macOS arm64), and the decisions
that follow from it. It exists because the knowledge base described Quack,
`CONNECT` and nested schemas from release notes, not from execution. TRAJS-15
re-verified the open questions from TRAJS-13 on the same pins;
`2.0.1-r.1` is still the newest published Node API, so there was no newer
engine to test.

Reproduce any row with `pnpm --dir packages/sql/duckdb test`; the remote cases
live in `test/integration/Remote.test.ts`, TLS in
`test/integration/RemoteTls.test.ts`, the multi-database cases in
`test/integration/Attach.test.ts`, the namespace cases in
`test/integration/Namespaces.test.ts`, and the local lakehouse cases in
`test/integration/Delta.test.ts` and `test/integration/Iceberg.test.ts`. The
Quack fixture (`test/utils/Quack.ts`) starts a real server on loopback, so no
external service is needed. The `quack` extension (about 46 MB) is downloaded
on first use; that one step needs network access and is reported as a
`ConnectionError` with an actionable message instead of being skipped.
PostgreSQL and MySQL need a live server; `test/integration/ExternalDatabases.test.ts`
reads `DUCKDB_POSTGRES_URL` / `DUCKDB_MYSQL_URL` and skips without them, and
`test/fixtures/external/docker-compose.yml` starts the endpoints used below.

## Decisions

1. **Remote access is not a separate layer or service.** A Quack server is just
   another catalog attached to the client's embedded instance. One
   `DuckdbClient` reads local tables and remote tables in the same statement,
   and client construction, connection leasing, spans and error classification
   are unchanged. The new surface is
   `DuckdbClientConfig.attach: ReadonlyArray<DuckdbAttachConfig>` plus
   `DuckdbClient.attachStatement`, executed once after the instance opens and
   before the initial ping.
2. **`CONNECT` is not exposed as configuration.** `CONNECT '<uri>'` switches the
   _current catalog_ for the connection that ran it and `DISCONNECT` switches it
   back. With pooled or serialized connections that state disagrees between
   leases, so the supported shape is `ATTACH ... AS alias` plus
   `catalog.schema.table` references. `CONNECT` still works through
   `sql.unsafe` when an application really wants it; the test pins that a second
   connection does not inherit the switch.
3. **No automatic reconnection.** The driver never re-attaches a broken Quack
   catalog. Recovery is `DETACH` + `ATTACH`, which the restart test exercises.
4. **`connection.interrupt()` is not remote cancellation.** It stops local work
   only. DuckDB 2.0.1 exposes a server-side RPC instead:
   `quack_cancel('<attached alias>', '<server connection id>')` from a **second
   connection on the same instance** cancels the running remote query, which
   fails with `INTERRUPT Error: Interrupted: query was cancelled`. Cancelling
   from the same connection is serialized behind the running statement and has
   no effect. The remote transaction can be left aborted, so recovery is an
   explicit `ROLLBACK`. DuckDB 2.0.1 still has no `statement_timeout`; bound
   remote statements with `Effect.timeout` and cancel them through the RPC.
5. **TLS is opt-in on both ends and trusts a fingerprint, not a CA file.** In
   2.0.1 a `quack:` URI defaults to **plaintext HTTP**; HTTPS requires
   `disable_ssl := false` plus `ssl_cert_file`/`ssl_key_file` on `quack_serve`.
   On the client, either `disable_ssl := false` or `ssl_fingerprint` selects
   HTTPS, and pinning is the only working trust path for a self-signed
   certificate. `ssl_cert_file` and `allow_other_hostname` are server arguments
   and `ATTACH` rejects them. Pinning skips hostname/SAN validation.
6. **Lakehouse formats are verified on the local filesystem only.** The `delta`
   extension attaches a local Delta directory and accepts `INSERT` (it commits a
   new log entry); the `iceberg` extension creates a real Iceberg v2 table with
   `COPY ... (FORMAT iceberg)` and reads it with `iceberg_scan`. Object storage,
   a REST/Glue catalog and Iceberg appends were not exercised.

## Verified matrix

| Capability                        | Result                                                                                                                                       | Evidence                                                                                                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a server                    | works: table function with named arguments                                                                                                   | `SELECT * FROM quack_serve(listen_uri := 'quack:127.0.0.1:9494', disable_ssl := true, token := 'tok3n')` → `listen_url`, `auth_token`                                                 |
| Token rules                       | required for every attach; at least 4 characters                                                                                             | missing token: `Invalid Input Error: Could not find a Quack authentication token`; 3-char token: `Quack server token must be at least 4 characters long`                              |
| Attach a server                   | works, auto-installs the extension when absent                                                                                               | `ATTACH 'quack:127.0.0.1:9494' AS remote (TYPE quack, TOKEN 'tok3n')`                                                                                                                 |
| Read / write                      | works; writes execute on the server                                                                                                          | insert through the attachment is visible to the server connection                                                                                                                     |
| Cross-catalog join                | works                                                                                                                                        | local table joined with `remote.main.remote_t` in one statement                                                                                                                       |
| Nested schemas                    | work once the parent schema exists                                                                                                           | `CREATE SCHEMA finance`, then `CREATE SCHEMA finance.reports`, then `remote.finance.reports.q1`                                                                                       |
| `CONNECT` / `DISCONNECT`          | connection-scoped current catalog                                                                                                            | a second connection on the same instance still sees only local tables                                                                                                                 |
| `READ_ONLY` attach                | not implemented for Quack                                                                                                                    | `Not implemented Error: READ_ONLY is not currently supported for Quack databases`                                                                                                     |
| Authentication failure            | `AuthenticationError`                                                                                                                        | wrong token: `Invalid Input Error: Authentication failed`                                                                                                                             |
| Server process disappears         | `ConnectionError`, local connection stays usable                                                                                             | killed server: `IO Error: Failed to send message: ... Could not connect to server`                                                                                                    |
| Server restart                    | existing attachment may keep working (HTTP keep-alive) or fail `Invalid Input Error: Invalid connection id`; recovery is `DETACH` + `ATTACH` | restart test                                                                                                                                                                          |
| Parameterized statements          | **still not supported on 2.0.1-r.1 (latest)**                                                                                                | every `?`/`$1` statement: `Invalid Input Error: Values were not provided for the following parameters: 1, 2`; `quack_query` has no parameter argument                                 |
| `interrupt()` on a remote query   | does not cancel remote work                                                                                                                  | interrupt after 300 ms left a cross join running and blocked the connection                                                                                                           |
| `quack_cancel`                    | works from a second connection: the query fails `INTERRUPT` and the remote transaction may need `ROLLBACK`                                   | `test/integration/Remote.test.ts`                                                                                                                                                     |
| `quack_stop`                      | stops the whole server, not one query                                                                                                        | `CALL quack_stop('quack:127.0.0.1:9494')` → `Stopped listening ...`; used by the restart test                                                                                         |
| Statement timeout                 | none in 2.0.1                                                                                                                                | no `statement_timeout` setting; `StatementTimeoutError` stays unreachable                                                                                                             |
| TLS server                        | works, but only with `disable_ssl := false` and a certificate/key; `quack:` alone stays HTTP                                                 | `quack_generate_keys(directory := ...)` → `cert_file`, `key_file`, `fingerprint`; `quack_serve(..., disable_ssl := false, ssl_cert_file := ..., ssl_key_file := ...)` → `https://...` |
| TLS attach with `ssl_fingerprint` | works; fingerprint pinning alone selects HTTPS and accepts the self-signed certificate                                                       | `test/integration/RemoteTls.test.ts`                                                                                                                                                  |
| TLS attach without a pin          | self-signed certificate rejected                                                                                                             | `IO Error: ... SSL peer certificate or SSH remote key was not OK`                                                                                                                     |
| TLS client CA / hostname options  | not available on `ATTACH`                                                                                                                    | `ssl_cert_file` / `allow_other_hostname` → `Binder Error: Unrecognized option for attach`                                                                                             |
| TLS hostname verification         | skipped when a fingerprint is pinned                                                                                                         | CN=localhost certificate without SAN accepted for `127.0.0.1` and for `localhost`                                                                                                     |
| Plaintext client to TLS server    | fails on the first request                                                                                                                   | `ATTACH` without TLS options → `Server returned nothing (no headers, no data)`                                                                                                        |
| ATTACH another DuckDB file        | works, read/write, cross-file joins                                                                                                          | `test/integration/Attach.test.ts`                                                                                                                                                     |
| ATTACH SQLite                     | works, read/write, verified with `node:sqlite`                                                                                               | same file; SQLite exposes only `main` (`SQLite databases only have a single schema - "main"`)                                                                                         |
| ATTACH PostgreSQL / MySQL         | works end to end against containers: DDL, parameterized DML, `alias.schema.table`, pushdown                                                  | `test/integration/ExternalDatabases.test.ts`, `test/fixtures/external/docker-compose.yml`                                                                                             |
| ATTACH Delta (local path)         | works: read through `alias.main.alias`, `INSERT` commits a new Delta log entry                                                               | `test/integration/Delta.test.ts`                                                                                                                                                      |
| Delta on object storage           | not verified                                                                                                                                 | needs S3/ADLS/GCS credentials and a metastore                                                                                                                                         |
| Iceberg local write / read        | works: `COPY ... (FORMAT iceberg)` writes metadata + Avro manifests, `iceberg_scan` reads them                                               | `test/integration/Iceberg.test.ts`                                                                                                                                                    |
| ATTACH Iceberg (catalog)          | not verified                                                                                                                                 | needs a REST/Glue catalog; local `ATTACH ... (TYPE iceberg)` asks for `AUTHORIZATION_TYPE`/secret                                                                                     |
| Nested schema without parent      | `SqlSyntaxError`                                                                                                                             | `CREATE SCHEMA finance.reports` on an empty database: `"finance" is not a catalog or schema`                                                                                          |
| Remote pushdown                   | whole statement executes remotely                                                                                                            | `EXPLAIN` reports `Quack Query By Name`; SQL semantics unchanged                                                                                                                      |

### Latency, measured on loopback

| Case                          | Local         | Remote (Quack) |
| ----------------------------- | ------------- | -------------- |
| Aggregate over 1,000,000 rows | 0.25 ms/query | 1.8 ms/query   |
| Fetch 1,000,000 rows          | 9 ms          | 18.8 ms        |

These are single-process, loopback numbers. They bound the RPC overhead only;
a real network adds its own latency, which the driver does not retry or hide.

## Configuration

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const sql = yield* DuckdbClient.DuckdbClient
  return yield* sql`select * from remote.finance.reports.q1`
})

const layer = DuckdbClient.layer({
  attach: [
    {
      alias: "remote",
      url: "quack:127.0.0.1:9494",
      type: "quack",
      options: { token: process.env.QUACK_TOKEN! }
    },
    { alias: "analytics", url: "/data/analytics.duckdb", type: "duckdb", options: { read_only: true } }
  ]
})
```

`attachStatement` is exported for callers that build the statement themselves;
the client uses the same function, so the SQL text cannot drift from the
configuration.

## Executable example

The program below attaches a second local database and queries both catalogs in
one statement. It is the same `attach` configuration a Quack server uses:

<!-- example: examples/attach.ts -->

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

    // `attach` runs once when the client starts, before the first statement,
    // and every leased connection sees the catalog. Use `catalog.schema.table`
    // names to reach it; a remote Quack server uses the same shape.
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

## TLS

Generate a self-signed pair with the extension itself, then serve HTTPS and pin
the reported fingerprint:

```sql
-- server side
SELECT * FROM quack_generate_keys(directory := '/tmp/quack-keys');
-- → cert_file='/tmp/quack-keys/server.pem', key_file='.../private_key.pem', fingerprint='AA:...'
SELECT * FROM quack_serve(
  listen_uri := 'quack:127.0.0.1:9494',
  disable_ssl := false,
  ssl_cert_file := '/tmp/quack-keys/server.pem',
  ssl_key_file := '/tmp/quack-keys/private_key.pem',
  token := 'tok3n'
);
```

```ts
DuckdbClient.layer({
  attach: [{
    alias: "remote",
    url: "quack:127.0.0.1:9494",
    type: "quack",
    options: {
      token: "tok3n",
      disable_ssl: false,
      ssl_fingerprint: "AA:BB:..." // SHA-256, colon-separated
    }
  }]
})
```

`ssl_fingerprint` on its own also enables HTTPS. Without a pin, only a
certificate the platform trust store accepts works; there is no `ATTACH` option
for a CA file. Pinning ignores the certificate subject (a CN=localhost
certificate was accepted for `127.0.0.1`) and `allow_other_hostname` is a
`quack_serve` option that had no observable effect on loopback attaches.

## Cancelling a runaway remote query

The client connection that runs the query cannot cancel it; use a second
connection on the same instance (a pooled client or two raw connections):

```sql
-- on the control connection, after finding the id server-side
SELECT * FROM quack_active_connections(); -- connection_id, query, state
SELECT * FROM quack_cancel('remote', '17C1DC8AEA39B4E61028C7924B2A9355');
-- → connection_id | cancelled = true
```

The running statement fails with `INTERRUPT Error: Interrupted: query was
cancelled`, which the driver surfaces as a non-retryable `SqlError`
(`UnknownError` with `category: "INTERRUPT"`). If the next remote statement
reports `Current transaction is aborted`, run `ROLLBACK`; local statements keep
working in the meantime. `CALL quack_stop('<uri>')` is a bigger hammer that
stops the server for every client.

## Lakehouse formats on the local filesystem

```sql
-- Delta: attach a directory that contains _delta_log
ATTACH '/data/events_delta' AS delta (TYPE delta);
SELECT * FROM delta.main.delta;
INSERT INTO delta.main.delta VALUES (9, 'nine'); -- commits 000...01.json

-- Iceberg: COPY creates a new table, iceberg_scan reads it
COPY (SELECT i::bigint AS id FROM range(3) t(i)) TO '/data/events_iceberg' (FORMAT iceberg);
SELECT * FROM iceberg_scan('/data/events_iceberg');
```

`COPY ... (FORMAT iceberg)` only creates a table: a second `COPY` into the same
directory fails with `only creates new tables`. Appending to Iceberg needs a
catalog and is not covered.

## Limitations and follow-ups

- **No parameter binding over Quack.** Every template value becomes a `?`
  placeholder, and the extension rejects any parameterized statement. A remote
  statement must inline its values (`sql.unsafe`) or move the values into a
  local table and join. Re-verified on `2.0.1-r.1` (the newest published
  version) and on `quack_query`, which has no parameter argument.
  `test/integration/Remote.test.ts` pins the error so a release that adds
  binding fails the test and prompts an update here.
- **Cancellation is an RPC, not `interrupt()`.** `interrupt()` only affects
  local execution and DuckDB 2.0.1 has no `statement_timeout`. Use
  `quack_cancel` from a second connection plus `ROLLBACK`; keep remote
  statements bounded so a cancelled lease is not held indefinitely.
- **`READ_ONLY` is not implemented for Quack.** Attach read-write and enforce
  read-only with privileges on the server instead.
- **TLS trust is pinning-only in practice.** `ATTACH` accepts neither
  `ssl_cert_file` nor `allow_other_hostname`; a self-signed certificate must be
  pinned, and pinning does not check the hostname. Certificate rotation changes
  the fingerprint and therefore the configuration.
- **PostgreSQL and MySQL are verified, but only when a server is supplied.**
  The suite skips without `DUCKDB_POSTGRES_URL` / `DUCKDB_MYSQL_URL`; the
  container recipe is in `test/fixtures/external/`. A CI job that starts those
  containers would turn the skip into a gate.
- **Iceberg and Delta are verified on local paths only.** Object storage,
  catalog authorization, Iceberg appends and Delta time travel are unverified.
  `ATTACH ... (TYPE iceberg)` needs a catalog, so only `COPY`/`iceberg_scan`
  are covered.
- **The single-writer model is unchanged.** A Quack server is one process that
  owns the database file; clients write through it. Two servers still cannot
  open the same file for writing, and multi-process lock behavior remains
  covered by the existing fault matrix.

## References

- DuckDB 2.0 knowledge base §2.2 (Quack/CONNECT), §2.3 (ATTACH, nested schemas),
  §7.3 (extensions)
- DuckDB 2.0.1 measured behavior record §9 (previously unverified list)
- `quack_active_connections`, `quack_cancel`, `quack_generate_keys`,
  `quack_serve` and `quack_stop` signatures from
  `duckdb_functions()` / `duckdb_settings()` on 2.0.1
