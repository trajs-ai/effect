---
"@effect/sql-duckdb": patch
---

Move the package documents into `docs/`, with `docs/README.md` as the index, so the package root keeps only `README.md` and the README is a short introduction, installation guide, quick start and documentation index. `package.json` now publishes `docs/**/*.md`, and `test/docs/Links.test.ts` fails on a broken relative link, a missing heading, an unpublished document or a topic document left in the package root.

Export `DuckdbConnection` and `DuckdbPool` from the package barrel, matching the `PgConnection` / `PgPool` layout of the official SQL drivers; both modules are documented as unstable public modules instead of being marked internal while remaining importable.
