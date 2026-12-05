---
"@effect/sql-duckdb": patch
---

Reuse the core SQL client machinery instead of driver-specific patches. `serializedConnections` leases through `SqlClient.makeSqliteAcquirers`, so a failed `COMMIT` cleanup rolls back or poisons the connection the same way as the SQLite drivers, and `pooledConnections` leases from the core `Pool` with a 60-second idle TTL and invalidation on failed-COMMIT cleanup. Nested `withTransaction` now uses the new core `transactionNesting: "join"` option instead of a monkey-patched `withTransaction`. An invalid `attach` configuration (alias, url, type, option name or option value) now fails client construction with an `UnknownError` `SqlError` on the error channel instead of throwing a defect.
