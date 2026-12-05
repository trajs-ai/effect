---
"effect": minor
---

Add an optional `transactionNesting` setting to `SqlClient.MakeOptions` and `SqlClient.makeWithTransaction`. It defaults to `"savepoint"` and is fully backward compatible. `"join"` runs a nested transaction directly in the transaction already open in the fiber, for databases such as DuckDB that have no savepoints: no savepoint is emitted, the body commits nothing on its own, and its failure propagates to the outer level. A statement or nested transaction from a fiber that outlives the transaction still fails instead of starting a new one.
