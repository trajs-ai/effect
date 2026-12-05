---
"effect": minor
---

Add an optional `onRecordUpdate` parameter to `Statement.makeCompilerSqlite`, so a dialect that shares SQLite's placeholders and identifier escaping can supply its own `updateValues` rendering instead of copying the compiler. The parameter defaults to the previous behavior and is fully backward compatible.
