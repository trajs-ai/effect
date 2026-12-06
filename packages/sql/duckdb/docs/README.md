# `@effect/sql-duckdb` documentation

The [package README](../README.md) installs the package and runs a minimal
query. Everything DuckDB-specific that a user may need after that lives here,
one document per topic. Each document names the test file that pins the tested
behavior and states the engine and driver versions where a claim depends on
them.

## Index

| Document | Read it for | Pinned by |
| --- | --- | --- |
| [CAPABILITIES.md](./CAPABILITIES.md) | Supported, partial and unsupported DuckDB features, with the test or document that supports each row | `test/Client.test.ts`, `test/Statements.test.ts`, `test/Types.test.ts`, `test/Transactions.test.ts`, `test/Streaming.test.ts`, `test/Errors.test.ts`, `test/Writes.test.ts`, `test/Migrator.test.ts`, `test/Attach.test.ts` |
| [TYPES.md](./TYPES.md) | The `js` / `json` / `raw` result representations, the DuckDB type → JavaScript matrix, parameter encoding and the `SqlSchema` boundary | `test/Types.test.ts`, `test/Statements.test.ts` |
| [STATEMENTS.md](./STATEMENTS.md) | Statement compilation, prepared and unprepared execution, streaming, interruption, name transforms and spans | `test/Statements.test.ts`, `test/Streaming.test.ts`, `test/Client.test.ts` |
| [TRANSACTIONS.md](./TRANSACTIONS.md) | Nested transactions, error invalidation, the single-writer model, connection strategies and `readOnly` | `test/Transactions.test.ts` |
| [WRITES.md](./WRITES.md) | Bulk `INSERT`, the appender, `COPY ... FROM`, and how to choose between them | `test/Writes.test.ts` |
| [MIGRATIONS.md](./MIGRATIONS.md) | The migrations table, one transaction per batch, ordering and idempotency, and the schema dump | `test/Migrator.test.ts` |
| [ERRORS.md](./ERRORS.md) | DuckDB error classification, the reason and retryability table, and log redaction | `test/Errors.test.ts` |
| [ATTACH.md](./ATTACH.md) | Attaching other databases and catalogs, including remote Quack servers | `test/Attach.test.ts` |

## Keeping these documents honest

- Every public symbol named here exists in the package's export surface; the
  source of truth is `src/index.ts` and the modules it re-exports.
- Test paths are relative to the package root. A path that no longer exists is
  a documentation bug.
- The README example and the main `WRITES.md` example are executed against a
  real in-memory database before being published; the other TypeScript blocks
  are illustrative and use only public API.
- Relative links between documents are checked by hand; keep them resolving
  when a file moves.

## Adding or removing a document

1. Add the file here and to the index above.
2. Link it from the README if a user should find it without this page.
3. Keep `docs/**/*.md` in `package.json` `files` when the document is
   user-facing. Internal process notes do not belong in this directory because
   the glob publishes everything here.
