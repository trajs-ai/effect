# DuckDB capability matrix

This is the acceptance matrix for `@effect/sql-duckdb`: every capability the
package claims is either backed by a test in this repository or marked as not
supported with the reason. It is written against DuckDB `2.0.1` and
`@duckdb/node-api` `2.0.1-r.1`, the versions pinned in `package.json`.

Read a row as follows:

- **supported** — the driver implements it and a test in `test/` proves the
  behavior;
- **partial** — the driver implements the part that DuckDB or the Neo client
  makes possible, and the missing part is stated;
- **not supported** — deliberate; the engine, the client or this package's
  scope prevents it, and the reason is stated.

| Capability | Status | Evidence |
| --- | --- | --- |
| Client lifecycle, in-memory and file databases, scoped release | supported | `test/Client.test.ts` |
| Instance cache per `(filename, instance options)` and conflict detection | supported | `test/Client.test.ts` |
| Connection strategies: serialized and pooled | supported | `test/Client.test.ts`, `test/Transactions.test.ts` |
| Statement compiler: `?` placeholders, bind order, identifier quoting, `sql.insert` / `sql.update` / `sql.in` | supported | `test/Statements.test.ts` |
| Compiler reuse of the shared `sqlite` compiler, including the `sqlite` branch of `sql.onDialect` | supported | `test/Statements.test.ts` |
| Query and result name transforms | supported | `test/Client.test.ts`, `test/Statements.test.ts` |
| Parameter binding from the inferred column type, prepared and unprepared paths | supported | `test/Statements.test.ts`, `test/Types.test.ts` |
| Type codec: `js` / `json` / `raw` representations, `Date`, `DECIMAL`, `UUID`, `BLOB`, `BIT`, `LIST`, `STRUCT`, `MAP`, `UNION`, `VARIANT`, `INTERVAL` | supported | `test/Types.test.ts` |
| Duplicate column names (`a`, `a:1`) in every representation | supported | `test/Types.test.ts` |
| Streamed results in 2,048-row native chunks with backpressure | supported | `test/Streaming.test.ts` |
| Early stream stop, interruption and connection release | supported | `test/Streaming.test.ts` |
| Transaction commit, rollback and nested `withTransaction` joining the outer transaction | supported | `test/Transactions.test.ts` |
| Retryable write conflicts and read-only write rejection | supported | `test/Transactions.test.ts` |
| Error classification, retryability and message redaction | supported | `test/Errors.test.ts` |
| Migrations, numeric ordering, full-batch rollback, idempotent reruns, schema dump | supported | `test/Migrator.test.ts` |
| Bulk `INSERT`: multi-row, `BY NAME`, `OR IGNORE` / `OR REPLACE`, `ON CONFLICT`, `RETURNING` | supported | `test/Writes.test.ts` |
| `COPY ... FROM` with a bound source path and validated options | supported | `test/Writes.test.ts` |
| Appender via `client.withAppender`, including transaction rollback | supported | `test/Writes.test.ts` |
| `ATTACH` of another DuckDB file and cross-catalog queries | supported | `test/Attach.test.ts` |
| `SqlSchema` / `SqlModel` decoding from the selected representation | supported | `test/Types.test.ts` |
| Tracing spans with the driver identity, namespace, SQL text and method | supported | `test/Client.test.ts` |
| Type-level service separation (`DuckdbClient`, `DuckdbMigrator`) | supported | `typetest/DuckdbClient.tst.ts`, `typetest/DuckdbMigrator.tst.ts` |
| `ATTACH` of SQLite, PostgreSQL, MySQL, Iceberg, Delta and Quack | partial | The engine supports them through the same `attach` option; only the local DuckDB path is covered by this package's tests. See `docs/ATTACH.md`. |
| Quack parameterized statements | not supported | Quack `2.0.1-r.1` rejects every `?` / `$1` statement; inline values or a local join instead. See `docs/ATTACH.md`. |
| Remote cancellation with `quack_cancel` and TLS fingerprint pinning | not covered | Engine RPCs, not wrapped by this package. Cancelling a fiber only interrupts local execution. See `docs/ATTACH.md`. |
| Appender for `UNION` columns | not supported | The Neo client lists `UNION` Appender support as incomplete; the prepared-parameter path is covered instead. See `docs/TYPES.md`. |
| `SAVEPOINT` and per-statement nested transactions | not supported | DuckDB 2.0 has no `SAVEPOINT`; a nested `withTransaction` joins the outer transaction. `test/Transactions.test.ts`. |
| Multi-statement script atomicity | not supported | DuckDB runs a script statement by statement; wrap it in `withTransaction` when atomicity is required. `test/Statements.test.ts`, `test/Transactions.test.ts`. |
| `VARIANT` object/array encoding | not supported | Encoding is scalar-only; nested containers decode but must be written as a scalar form. See `docs/TYPES.md`. |
| `DECIMAL` precision in `js` mode | partial | `js` reads `DECIMAL` as a `number`; use `json` or `raw` past ~15–17 significant digits. See `docs/TYPES.md`. |
| Statement timeouts | not supported | DuckDB 2.0.1 has no statement-timeout setting, so `StatementTimeoutError` is unreachable from this driver. See `docs/ERRORS.md`. |

## Running the suite

All tests use an in-memory DuckDB by default and a temporary file for
persistence, locking and WAL cases. No system DuckDB installation, network
access or external service is required.

```sh
pnpm vitest run --project @effect/sql-duckdb   # the whole package suite
pnpm --dir packages/sql/duckdb check           # package type check
```

## Known limitations

- No `SAVEPOINT`: nested transactions join the outer transaction.
- Single writer per database file; concurrent writers fail with a retryable
  `SerializationError` and must retry the whole transaction.
- Quack `2.0.1` rejects parameterized statements; TLS trust is fingerprint
  pinning, and Iceberg/Delta object storage is unverified.
- `UNION` Appender writes are unverified; `MAP` is covered.
- `VARIANT` encoding is scalar-only.
- `DECIMAL` in `js` mode loses precision past ~15–17 digits; use `json` or
  `raw`.
- `TIMESTAMP` decoded to a `Date` truncates to milliseconds.
- `TIME` is microseconds as a `bigint`, not a `Date` or string.
- `JSON` is the `VARCHAR` alias and is not parsed by the driver.
