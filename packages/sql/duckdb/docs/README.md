# `@effect/sql-duckdb` documentation

The [package README](../README.md) covers installation and a minimal query.
Everything DuckDB-specific that a user may need after that lives here, one
document per topic. Each document states the engine and client versions it was
verified against and names the test that pins it.

## Index

| Document | Read it for | Pinned by |
| --- | --- | --- |
| [CAPABILITIES.md](./CAPABILITIES.md) | Supported, partial and unsupported DuckDB 2.0 features, with the test that proves each row, plus the upgrade checklist and known limitations | `test/Capabilities.test.ts` |
| [TYPES.md](./TYPES.md) | `js` / `json` / `raw` result representations, the DuckDB type → JavaScript matrix, parameter encoding and the `SqlSchema` boundary | `test/DuckdbTypeCodec.test.ts`, `test/TypeCodec.test.ts` |
| [STATEMENTS.md](./STATEMENTS.md) | Statement compilation, prepared and unprepared execution, streaming, interruption and connection release | `test/Compiler.test.ts`, `test/PreparedStatements.test.ts`, `test/Streaming.test.ts` |
| [TRANSACTIONS.md](./TRANSACTIONS.md) | Nested transactions, error invalidation, the single-writer model, WAL and `readOnly` connections | `test/Transactions.test.ts` |
| [WRITES.md](./WRITES.md) | Bulk `INSERT`, the Appender and `COPY ... FROM`, and how to choose between them | `test/Insert.test.ts`, `test/Appender.test.ts`, `test/Copy.test.ts` |
| [MIGRATIONS.md](./MIGRATIONS.md) | The migrations table, one transaction per batch, ordering and idempotency, and the schema dump | `test/Migrator.test.ts` |
| [REMOTE.md](./REMOTE.md) | `ATTACH`, Quack, `CONNECT` vs `ATTACH`, TLS pinning, remote cancellation and the lakehouse formats | `test/Attach.test.ts`, `test/Remote.test.ts`, `test/RemoteTls.test.ts` |
| [ERRORS.md](./ERRORS.md) | DuckDB error category parsing, the reason and retryability table, and log redaction | `test/DuckdbError.test.ts`, `test/ErrorClassification.test.ts` |
| [TESTING.md](./TESTING.md) | Suite layout, fixtures, fault injection, version pins and the TDD playbook | the suite itself |

## Keeping these documents honest

- TypeScript blocks are inline: they are not files the suite executes, so the
  code in a document is illustrative rather than a checked program.
- `docs/CAPABILITIES.md` rows cite paths relative to the package root;
  `test/Capabilities.test.ts` fails on a path that no longer exists.
- Relative links between documents are checked by hand; keep them resolving
  when a file moves.

## Adding or removing a document

1. Add the file here and to the index above.
2. Link it from the README index if a user should find it without this page.
3. Add `docs/**/*.md` coverage in `package.json` `files` (the glob already
   covers new files).
4. Cite the document from the row it describes in `docs/CAPABILITIES.md` when a
   capability depends on it.
