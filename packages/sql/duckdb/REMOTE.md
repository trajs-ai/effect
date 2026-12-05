# Remote and multi-database access

This document records what was **measured** on 2026-12-05 against DuckDB
`v2.0.1` with `@duckdb/node-api` `2.0.1-r.1` (macOS arm64), and the decisions
that follow from it. It exists because the knowledge base described Quack,
`CONNECT` and nested schemas from release notes, not from execution.

Reproduce any row with `pnpm --dir packages/sql/duckdb test`; the remote cases
live in `test/integration/Remote.test.ts`, the multi-database cases in
`test/integration/Attach.test.ts` and the namespace cases in
`test/integration/Namespaces.test.ts`. The Quack fixture
(`test/utils/Quack.ts`) starts a real server on loopback, so no external
service is needed. The `quack` extension (about 46 MB) is downloaded on first
use; that one step needs network access and is reported as a `ConnectionError`
with an actionable message instead of being skipped.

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
4. **Remote queries have no effective timeout.** `connection.interrupt()` stops
   local work, but it does not cancel work already running on a Quack server.
   The attachment must therefore be used with bounded statements; see the
   limitation below.

## Verified matrix

| Capability                      | Result                                                                                                                                       | Evidence                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a server                  | works: table function with named arguments                                                                                                   | `SELECT * FROM quack_serve(listen_uri := 'quack:127.0.0.1:9494', disable_ssl := true, token := 'tok3n')` → `listen_url`, `auth_token`                    |
| Token rules                     | required for every attach; at least 4 characters                                                                                             | missing token: `Invalid Input Error: Could not find a Quack authentication token`; 3-char token: `Quack server token must be at least 4 characters long` |
| Attach a server                 | works, auto-installs the extension when absent                                                                                               | `ATTACH 'quack:127.0.0.1:9494' AS remote (TYPE quack, TOKEN 'tok3n')`                                                                                    |
| Read / write                    | works; writes execute on the server                                                                                                          | insert through the attachment is visible to the server connection                                                                                        |
| Cross-catalog join              | works                                                                                                                                        | local table joined with `remote.main.remote_t` in one statement                                                                                          |
| Nested schemas                  | work once the parent schema exists                                                                                                           | `CREATE SCHEMA finance`, then `CREATE SCHEMA finance.reports`, then `remote.finance.reports.q1`                                                          |
| `CONNECT` / `DISCONNECT`        | connection-scoped current catalog                                                                                                            | a second connection on the same instance still sees only local tables                                                                                    |
| `READ_ONLY` attach              | not implemented for Quack                                                                                                                    | `Not implemented Error: READ_ONLY is not currently supported for Quack databases`                                                                        |
| Authentication failure          | `AuthenticationError`                                                                                                                        | wrong token: `Invalid Input Error: Authentication failed`                                                                                                |
| Server process disappears       | `ConnectionError`, local connection stays usable                                                                                             | killed server: `IO Error: Failed to send message: ... Could not connect to server`                                                                       |
| Server restart                  | existing attachment may keep working (HTTP keep-alive) or fail `Invalid Input Error: Invalid connection id`; recovery is `DETACH` + `ATTACH` | restart test                                                                                                                                             |
| Parameterized statements        | **not supported by Quack 2.0.1**                                                                                                             | every `?`/`$1` statement: `Invalid Input Error: Values were not provided for the following parameters: 1, 2`                                             |
| `interrupt()` on a remote query | does not cancel remote work                                                                                                                  | interrupt after 300 ms left a cross join running for more than three minutes and blocked the connection                                                  |
| ATTACH another DuckDB file      | works, read/write, cross-file joins                                                                                                          | `test/integration/Attach.test.ts`                                                                                                                        |
| ATTACH SQLite                   | works, read/write, verified with `node:sqlite`                                                                                               | same file; SQLite exposes only `main` (`SQLite databases only have a single schema - "main"`)                                                            |
| ATTACH PostgreSQL / MySQL       | extension loads; a refused TCP connection maps to `ConnectionError`                                                                          | no live server available, so end-to-end behavior is unverified (see follow-ups)                                                                          |
| ATTACH Iceberg / Delta          | not verified                                                                                                                                 | needs a catalog and object storage                                                                                                                       |
| Nested schema without parent    | `SqlSyntaxError`                                                                                                                             | `CREATE SCHEMA finance.reports` on an empty database: `"finance" is not a catalog or schema`                                                             |
| Remote pushdown                 | whole statement executes remotely                                                                                                            | `EXPLAIN` reports `Quack Query By Name`; SQL semantics unchanged                                                                                         |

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

## Limitations and follow-ups

- **No parameter binding over Quack.** Every template value becomes a `?`
  placeholder, and the extension rejects any parameterized statement. A remote
  statement must inline its values (`sql.unsafe`) or move the values into a
  local table and join. This is a DuckDB/Quack limitation, not a compiler bug;
  `test/integration/Remote.test.ts` pins the error message so a future release
  that adds binding fails the test and prompts an update here.
- **No cancellation or statement timeout.** `interrupt()` only affects local
  execution, and DuckDB 2.0.1 has no `statement_timeout`. A runaway remote query
  keeps the server busy after the client fiber is interrupted and blocks the
  leased connection until it finishes. Keep remote statements bounded, or run
  them through `sql.reserve`/a dedicated client so the rest of the pool stays
  available.
- **`READ_ONLY` is not implemented for Quack.** Attach read-write and enforce
  read-only with privileges on the server instead.
- **PostgreSQL / MySQL / Iceberg / Delta were not verified end to end.** The
  extensions load and their transport failures classify correctly, but this
  environment has no live servers. A follow-up issue tracks a container-based
  verification.
- **TLS and hostname verification were not exercised.** The measurements disable
  SSL (`disable_ssl := true`) on loopback. Quack enables TLS by default; the
  certificate options (`ssl_cert_file`, `ssl_key_file`, `allow_other_hostname`)
  are passed through `attach` options but untested here.
- **The single-writer model is unchanged.** A Quack server is one process that
  owns the database file; clients write through it. Two servers still cannot
  open the same file for writing, and multi-process lock behavior remains
  covered by the existing fault matrix.

## References

- DuckDB 2.0 knowledge base §2.2 (Quack/CONNECT), §2.3 (ATTACH, nested schemas),
  §7.3 (extensions)
- DuckDB 2.0.1 measured behavior record §9 (previously unverified list)
