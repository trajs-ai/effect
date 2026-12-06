---
"@effect/sql-duckdb": minor
---

Add `@effect/sql-duckdb`, an Effect SQL client for DuckDB 2.0.1 built on
`@duckdb/node-api`. `DuckdbClient.make` opens an instance and yields both a
DuckDB-specific client and the generic `SqlClient`; the instance is shared per
file path and configuration, connection strategies are serialized or pooled, and
the instance and its connections close with the enclosing scope.

The package covers the statement compiler (`?` placeholders, identifier quoting,
`sql.insert`, `sql.update`, `sql.updateValues` and `sql.in`), the type codec with
`js`, `json` and `raw` result representations, chunked streaming with
interruption, and the transaction contract for a database without `SAVEPOINT`
(single writer, nested `withTransaction` joins the outer transaction, write
conflicts are retryable). Failures are reported as typed `SqlError` reasons with
the engine's category mapped to Effect's retry policy, and string literals are
redacted before a message reaches a log line.

Bulk writes are provided by `client.insertQuery` (multi-row `INSERT`, `BY NAME`,
`OR IGNORE`/`OR REPLACE`, `ON CONFLICT` and `RETURNING`), `DuckdbCopy.copyFrom`
with a bound source path and validated options, and `client.withAppender`, which
closes the appender with its callback and participates in the surrounding
transaction. Migrations support numeric ordering, all-or-nothing batches,
idempotent reruns and a schema dump. `attach` opens another database at startup
with a quoted alias, and every statement records driver identity, namespace, SQL
text and method on its span.

The supported capability matrix and its known limitations are documented in
`docs/CAPABILITIES.md`.
