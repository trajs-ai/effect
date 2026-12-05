# `@effect/sql-duckdb` documentation

The [package README](../README.md) covers installation and a minimal query.
Everything DuckDB-specific that a user may need after that lives here, one
document per topic. Each document states the engine and client versions it was
verified against and names the test that pins it.

## Index

| Document | Read it for | Pinned by |
| --- | --- | --- |
| [CAPABILITIES.md](./CAPABILITIES.md) | Supported, partial and unsupported DuckDB 2.0 features, with the test that proves each row, plus the upgrade checklist and known limitations | `test/docs/Capabilities.test.ts` |
| [TYPES.md](./TYPES.md) | `js` / `json` / `raw` result representations, the DuckDB type → JavaScript matrix, parameter encoding and the `SqlSchema` boundary | `test/unit/TypeCodec.test.ts`, `test/integration/TypeCodec.test.ts` |
| [STATEMENTS.md](./STATEMENTS.md) | Statement compilation, prepared and unprepared execution, streaming, interruption and connection release | `test/unit/Compiler.test.ts`, `test/integration/PreparedStatements.test.ts`, `test/integration/Streaming.test.ts` |
| [TRANSACTIONS.md](./TRANSACTIONS.md) | Nested transactions, error invalidation, the single-writer model, WAL and `readOnly` connections | `test/integration/Transactions.test.ts` |
| [WRITES.md](./WRITES.md) | Bulk `INSERT`, the Appender and `COPY ... FROM`, and how to choose between them | `test/integration/Insert.test.ts`, `test/integration/Appender.test.ts`, `test/integration/Copy.test.ts` |
| [MIGRATIONS.md](./MIGRATIONS.md) | The migrations table, one transaction per batch, ordering and idempotency, and the schema dump | `test/integration/Migrator.test.ts` |
| [REMOTE.md](./REMOTE.md) | `ATTACH`, Quack, `CONNECT` vs `ATTACH`, TLS pinning, remote cancellation and the lakehouse formats | `test/integration/Attach.test.ts`, `test/integration/Remote.test.ts`, `test/integration/RemoteTls.test.ts` |
| [ERRORS.md](./ERRORS.md) | DuckDB error category parsing, the reason and retryability table, and log redaction | `test/unit/ErrorClassification.test.ts`, `test/integration/ErrorClassification.test.ts` |
| [TESTING.md](./TESTING.md) | Suite layout, fixtures, fault injection, version pins and the TDD playbook | the suite itself |

## Keeping these documents honest

- Every TypeScript example that claims to be runnable is a file under
  `examples/` embedded with an `<!-- example: examples/<name>.ts -->` marker.
  `test/docs/Examples.test.ts` requires the embedded block to be byte-identical
  to the file and runs every example against a real database.
- Relative links between documents are checked by
  `test/docs/Links.test.ts`: a link to a missing file, a missing heading or a
  document that `package.json` does not publish fails the build.
- `docs/CAPABILITIES.md` rows cite paths relative to the package root;
  `test/docs/Capabilities.test.ts` fails on a path that no longer exists.

## Adding or removing a document

1. Add the file here and to the index above.
2. Link it from the README index if a user should find it without this page.
3. Add `docs/**/*.md` coverage in `package.json` `files` (the glob already
   covers new files; `test/docs/Links.test.ts` verifies the published set).
4. Give it a gate: a test that fails when the document drifts, or an explicit
   line in this file stating why it is prose only.
