---
"@effect/sql-duckdb": minor
---

Add `@effect/sql-duckdb`, an Effect SQL client for DuckDB 2.0.1 built on `@duckdb/node-api`. It covers the compiler and type codec, `js`/`json`/`raw` result representations, streaming and interruption, the transaction contract (no `SAVEPOINT`, single writer), error classification, migrations with a schema dump, bulk inserts, `COPY ... FROM`, the Appender, and `ATTACH`/Quack remote catalogs. See `CAPABILITIES.md` for the support matrix and `README.md` for runnable examples.
