# @effect/sql-duckdb

An Effect SQL client for [DuckDB](https://duckdb.org), built on the [`@duckdb/node-api`](https://duckdb.org/docs/stable/clients/node_neo/overview) library.

## Installation

```sh
npm install effect @effect/sql-duckdb
```

## Getting started

`DuckdbClient.make` opens a DuckDB instance and yields both the DuckDB-specific
client and the generic `SqlClient`. It is scoped: the instance and its
connections close when the scope ends, so the example wraps it in
`Effect.scoped`.

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Console, Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

const program = Effect.gen(function*() {
  const sql = yield* DuckdbClient.make({ filename: ":memory:" })

  yield* sql`create table people (id integer primary key, name varchar)`
  yield* sql`insert into people values (${1}, ${"Ada"}), (${2}, ${"Bob"})`

  const rows = yield* sql<{ readonly id: number; readonly name: string }>`
    select id, name from people order by id
  `
  yield* Console.log(rows)
}).pipe(
  Effect.scoped,
  Effect.provide(Reactivity.layer)
)

Effect.runPromise(program)
```

`filename` defaults to `":memory:"`; pass a file path to persist the database.
The client also provides `client.insertQuery`, `client.withAppender` and
`DuckdbCopy.copyFrom` for bulk writes. The [package documentation](./docs/README.md)
covers types, statements, transactions, writes, migrations, errors and attached
databases.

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
