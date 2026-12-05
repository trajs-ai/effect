---
"@effect/sql-duckdb": patch
---

Remove the unused `DuckdbInsert.insert` and `DuckdbAppender.make` exports. `DuckdbInsert.insertQuery` with `client.insertQuery` is the supported way to run a compiled insert, and `DuckdbAppender.makeAppender` / `fromInstance` are the supported constructors.

Scope `DuckdbAppender.withAppender` to the callback: the appender now closes as soon as the callback returns, fails or is interrupted, instead of staying open until the enclosing scope ends. A reference held past the callback yields `DuckdbAppenderError` with reason `"Closed"`.

`DuckdbClient.insertQuery` and `DuckdbCopy.copyFrom` now share one internal compile-and-run step with identical error mapping, and the package publishes the documents linked from its README (`TYPES.md`, `TRANSACTIONS.md`, `REMOTE.md`, `MIGRATIONS.md`, `ERRORS.md`).
