# @effect/sql-duckdb

An Effect SQL client for [DuckDB](https://duckdb.org), built on the [`@duckdb/node-api`](https://duckdb.org/docs/stable/clients/node_neo/overview) library.

## Installation

```sh
npm install effect @effect/sql-duckdb
```

## Quick start

A complete program: open an in-memory database, create a table, insert rows
and read them back. The client is scoped, so the database closes when the
program ends.

<!-- example: examples/query.ts -->

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

// Every example in this directory is a complete program: it opens its own
// database, runs to completion and releases everything when the scope closes.
// `test/docs/Examples.test.ts` imports `program` and runs it, and README.md
// embeds the same source.
export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    yield* sql`create table people (id integer primary key, name varchar, score double)`
    yield* sql`insert into people values (${1}, ${"Ada"}, ${9.5}), (${2}, ${"Bob"}, ${7.25})`

    // Row objects keyed by the select-list names.
    const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      select id, name from people order by id
    `

    // Positional rows, when the column names are not needed.
    const values = yield* sql`select id, score from people order by id`.values

    return { rows, values }
  })
)
```

## Documentation

The package documents the parts where DuckDB differs from the other Effect SQL
drivers. Start with the index, which explains what each document covers and
which test keeps it honest:

- [Documentation index](./docs/README.md): what each document covers.
- [Capability matrix](./docs/CAPABILITIES.md): supported, partial and
  unsupported DuckDB 2.0 features, each with its test evidence.
- [Types and JavaScript values](./docs/TYPES.md): `js`, `json` and `raw` result
  representations, the type matrix and the parameter encoding rules.
- [Statements](./docs/STATEMENTS.md): compilation, prepared and unprepared
  execution, streaming and interruption.
- [Transactions](./docs/TRANSACTIONS.md): nesting, invalidation, the
  single-writer model and `readOnly` connections.
- [Writes](./docs/WRITES.md): bulk `INSERT`, the Appender and `COPY ... FROM`.
- [Migrations](./docs/MIGRATIONS.md): the migrations table, batch rollback and
  the schema dump.
- [Remote access](./docs/REMOTE.md): `ATTACH`, Quack, TLS and the measured
  limitations.
- [Errors](./docs/ERRORS.md): DuckDB category parsing, retryability and log
  redaction.
- [Testing](./docs/TESTING.md): the suite layout, fixtures and the TDD
  playbook.

## Links

- [Website](https://effect.website): documentation, guides, and news.
- [Reference](https://effect.website/docs/v4/api/sql-duckdb): API documentation for this package.
- [Discord](https://discord.gg/effect-ts): ask questions, share what you're building, and talk to the core team.
- [Community](https://effect.website/community-hub): meetups and events, or bring Effect to your own.
- [Issues](https://github.com/Effect-TS/effect/issues): bug reports and feature requests.

## Let's talk

Whether your team is considering Effect, rolling it out, or already running it in production, we'd love to hear from you: what you're building, what works, and what you need from Effect next.

- **Talk to the maintainers.** Introduce your team on [Discord](https://discord.gg/effect-ts) or email [contact@effectful.co](mailto:contact@effectful.co). We're happy to connect privately on Slack or Discord for feedback and help with adoption.
- **Production support.** We're exploring how to better support teams running Effect in production. If your organization has specific support needs, let's discuss them.
- **Adoption help.** Our [adoption partners](https://effect.website/adoption-partners) offer implementation, consulting, team extension, training, and commercial support.
