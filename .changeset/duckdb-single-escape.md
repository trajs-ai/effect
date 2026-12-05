---
"@effect/sql-duckdb": patch
---

Route identifier and string escaping through one internal module and build the statement compiler from `Statement.makeCompilerSqlite`. Generated SQL text and the public `DuckdbInsert.escapeIdentifier` / `escapeString` behavior are unchanged.
