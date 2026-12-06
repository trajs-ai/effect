# DuckDB 2.0 capability matrix

This is the acceptance matrix for `@effect/sql-duckdb`: every capability the
package claims is either backed by a test in this repository or marked as not
supported with the reason. It is written against DuckDB `2.0.1` and
`@duckdb/node-api` `2.0.1-r.1`, the versions pinned in `package.json`.

Read a row as follows:

- **supported** — the driver implements it and a test proves the behavior;
- **partial** — the driver implements the part that DuckDB 2.0.1 or the Neo
  client makes possible, and the missing part is stated;
- **not supported** — deliberate; the engine, the client or this package's
  scope prevents it, and the reason is stated.

`test/Capabilities.test.ts` fails the build when a `supported` or
`partial` row cites a path that does not exist, when a status is unknown, or
when an upgrade check from the DuckDB 2.0 knowledge base §10 is missing.

## Driver capabilities

| Capability                                                                                                                                           | Status        | Evidence                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client lifecycle, in-memory and file databases, scoped release                                                                                       | supported     | `test/Client.test.ts`, `test/Client.smoke.test.ts`                                                                                                                                                                                                                     |
| Connection strategies: serialized and pooled                                                                                                         | supported     | `test/Transactions.test.ts`, `test/Streaming.test.ts`                                                                                                                                                                                                      |
| Statement compiler: `?` placeholders, bind order, identifier quoting, `sql.insert` / `sql.update` / `sql.in`                                         | supported     | `test/Compiler.test.ts`, `test/Parameters.test.ts`                                                                                                                                                                                                                |
| Compiler reuse of the shared `sqlite` compiler, including the `sqlite` branch selected by `sql.onDialect` / `sql.onDialectOrElse`                    | supported     | `test/Compiler.test.ts`, `docs/STATEMENTS.md`                                                                                                                                                                                                                                          |
| Parameter binding from the inferred column type, prepared and unprepared paths                                                                       | supported     | `test/Parameters.test.ts`                                                                                                                                                                                                                                              |
| Type codec: `js` / `json` / `raw` representations, `Date`, `DECIMAL`, `UUID`, `BLOB`, `BIT`, `LIST`, `STRUCT`, `MAP`, `UNION`, `VARIANT`, `INTERVAL` | supported     | `test/DuckdbTypeCodec.test.ts`, `test/TypeCodec.test.ts`, `docs/TYPES.md`                                                                                                                                                                                                    |
| Duplicate column names (`a`, `a:1`) in every representation                                                                                          | supported     | `test/TypeCodec.test.ts`                                                                                                                                                                                                                                               |
| Streamed results in 2,048-row native chunks with backpressure                                                                                        | supported     | `test/Streaming.test.ts`                                                                                                                                                                                                                                               |
| Early stream stop, interruption and connection release                                                                                               | supported     | `test/Streaming.test.ts`, `test/ErrorClassification.test.ts`                                                                                                                                                                                               |
| Transaction commit, rollback and nested `withTransaction` joining the outer transaction                                                              | supported     | `test/Transactions.test.ts`, `docs/TRANSACTIONS.md`                                                                                                                                                                                                                         |
| Error classification, retryability and message redaction                                                                                             | supported     | `test/DuckdbError.test.ts`, `test/ErrorClassification.test.ts`, `docs/ERRORS.md`                                                                                                                                                                               |
| Migrations, numeric ordering, full-batch rollback, idempotent reruns, schema dump                                                                    | supported     | `test/Migrator.test.ts`, `docs/MIGRATIONS.md`                                                                                                                                                                                                                               |
| Bulk `INSERT`: multi-row, `BY NAME`, `OR IGNORE` / `OR REPLACE`, `ON CONFLICT`, `RETURNING`                                                          | supported     | `test/InsertQuery.test.ts`, `test/Insert.test.ts`                                                                                                                                                                                                                      |
| `COPY ... FROM` with a bound source path and validated options                                                                                       | supported     | `test/Copy.test.ts`                                                                                                                                                                                                                                                    |
| Appender for primitives and nested types, including `MAP`                                                                                            | supported     | `test/Appender.test.ts`                                                                                                                                                                                                               |
| Appender for `UNION` columns                                                                                                                         | not supported | The Neo client lists `UNION` Appender support as incomplete; the prepared-parameter path is covered, the Appender path is not. See `docs/TYPES.md`.                                                                                                                                     |
| `ATTACH` of DuckDB files, SQLite, PostgreSQL, MySQL, Iceberg, Delta and Quack                                                                        | partial       | `test/Attach.test.ts`, `test/Namespaces.test.ts`, `test/Remote.test.ts`, `test/RemoteTls.test.ts`, `test/Delta.test.ts`, `test/Iceberg.test.ts`, `test/ExternalDatabases.test.ts`, `docs/REMOTE.md` |
| Quack parameterized statements                                                                                                                       | not supported | Quack `2.0.1-r.1` rejects every `?`/`$1` statement (`Values were not provided ...`); inline literals or a local join instead. See `docs/REMOTE.md`.                                                                                                                                     |
| Remote cancellation with `quack_cancel`, TLS fingerprint pinning, local Delta/Iceberg and PostgreSQL/MySQL end-to-end                                | supported     | `test/Remote.test.ts`, `test/RemoteTls.test.ts`, `test/Delta.test.ts`, `test/Iceberg.test.ts`, `test/ExternalDatabases.test.ts`, `docs/REMOTE.md`                                                                           |
| Multi-statement script atomicity                                                                                                                     | not supported | DuckDB runs a script statement by statement; use an explicit transaction when atomicity is required. `test/Parameters.test.ts`, `docs/TRANSACTIONS.md`.                                                                                                                     |
| `SAVEPOINT` and per-statement nested transactions                                                                                                    | not supported | DuckDB 2.0 has no `SAVEPOINT`; a nested `withTransaction` joins the outer transaction. `test/Transactions.test.ts`.                                                                                                                                                    |
| Single-writer serialization and retryable write conflicts                                                                                            | supported     | `test/Transactions.test.ts`, `test/Migrator.test.ts`                                                                                                                                                                                                       |
| Read-only databases map writes to `AuthorizationError`                                                                                               | supported     | `test/Transactions.test.ts`, `test/ErrorClassification.test.ts`                                                                                                                                                                                            |
| `SqlSchema` / `SqlModel` decoding from the selected representation                                                                                   | supported     | `test/TypeCodec.test.ts`, `docs/TYPES.md`                                                                                                                                                                                                                                   |
| Tracing spans with the compiled SQL and execution method                                                                                             | supported     | `test/Spans.test.ts`                                                                                                                                                                                                                                                   |
| Type-level service separation (`DuckdbClient`, `DuckdbMigrator`)                                                                                     | supported     | `typetest/DuckdbClient.tst.ts`, `typetest/DuckdbMigrator.tst.ts`                                                                                                                                                                                                                   |
| Package registration and changeset presence                                                                                                          | supported     | `test/Release.test.ts`                                                                                                                                                                                                                                                        |

## DuckDB 2.0 upgrade checks (§10)

The knowledge base lists sixteen checks for an upgrade to 2.0. Each one is
either pinned by a regression test or explicitly out of this driver's scope.

| Item                                                                                | Status        | Evidence                                                                                                                                                                                |
| ----------------------------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1 storage format 69 and `storage_compatibility_version`                            | supported     | `test/Upgrade.test.ts`, `src/DuckdbClient.ts`                                                                                                                               |
| U2 an error aborts the explicit transaction                                         | supported     | `test/Transactions.test.ts`                                                                                                                                                 |
| U3 multi-statement scripts are not one transaction                                  | supported     | `test/Parameters.test.ts`, `test/Upgrade.test.ts`                                                                                                               |
| U4 `SAVEPOINT` is still unsupported                                                 | not supported | `test/Transactions.test.ts`; nested transactions join the outer one.                                                                                                        |
| U5 `MERGE INTO` multi-match and `UPDATE ... FROM` single-update behavior            | supported     | `test/Upgrade.test.ts`                                                                                                                                                      |
| U6 `SHOW table` is replaced by `DESCRIBE`                                           | supported     | `test/Upgrade.test.ts`                                                                                                                                                      |
| U7 only `lambda x: ...` is accepted; `x -> ...` is deprecated                       | supported     | `test/Upgrade.test.ts`                                                                                                                                                      |
| U8 PEG parser semantics: `~` partial match, factorial, `X'...'` / `B'...'` literals | supported     | `test/Upgrade.test.ts`                                                                                                                                                      |
| U9 untyped `NULL` columns have the `"NULL"` type                                    | supported     | `test/TypeCodec.test.ts`, `test/Upgrade.test.ts`                                                                                                                |
| U10 `preserve_identifier_case` is a string setting                                  | supported     | `test/Upgrade.test.ts`, `test/Migrator.test.ts`                                                                                                                 |
| U11 deprecated S3 URL parameters and secrets                                        | not supported | The driver exposes no S3 helper; configure secrets through `DuckdbClientConfig.options` or `ATTACH` options.                                                                            |
| U12 `//` and `%` by zero raise; `/` returns infinity                                | supported     | `test/Upgrade.test.ts`                                                                                                                                                      |
| U13 removed profiling and HTTP logging settings                                     | not supported | Those settings belong to the engine, not this driver; nothing in the package sets them.                                                                                                 |
| U14 C API v2 for binary extensions                                                  | not supported | Out of scope: this package consumes `@duckdb/node-api`, it does not build extensions.                                                                                                   |
| U15 ICU is an extension, not part of the core build                                 | partial       | `TIMESTAMPTZ` round-trips (`test/TypeCodec.test.ts`), but the package does not load the `icu` extension, so locale collations and non-Gregorian calendars are not verified. |
| U16 the Node client version is bound to the engine version                          | supported     | `test/utils.ts`, `test/Versions.test.ts`, `test/Release.test.ts`                                                                                           |

## Running the suite

All required tests use an in-memory DuckDB by default and a temporary file for
persistence, locking and WAL cases. No system DuckDB installation or CLI is
required; the only network step is the Quack extension download in
`test/Remote.test.ts`.

```sh
pnpm vitest run --project @effect/sql-duckdb   # the whole package suite
pnpm --dir packages/sql/duckdb check           # package type check
```

## Release

- `@duckdb/node-api` is pinned to `2.0.1-r.1`; `test/Versions.test.ts`
  asserts the declared version and the engine version at runtime.
- Every registration point is asserted by `test/Release.test.ts`:
  `tsconfig.packages.json`, `tsconfig.tests.json`, `vitest.config.ts`,
  `.changeset/config.json`, the root `README.md` and the changeset file.

## Known limitations

- No `SAVEPOINT`: nested transactions join the outer transaction.
- Single writer per database file; concurrent writers fail with a retryable
  `SerializationError` and must retry the whole transaction.
- Quack `2.0.1` rejects parameterized statements; cancel a remote query with
  `quack_cancel` from a second connection. TLS trust is SHA-256 fingerprint
  pinning, and Iceberg/Delta object storage is unverified.
- `UNION` Appender writes are unverified; `MAP` is covered.
- `VARIANT` encoding is scalar-only.
- `DECIMAL` in `js` mode loses precision past ~15–17 digits; use `json` or
  `raw`.
- `TIMESTAMP` decoded to a `Date` truncates to milliseconds.
- `TIME` is microseconds as a `bigint`, not a `Date` or string.
- `JSON` is the `VARCHAR` alias and is not parsed by the driver.
