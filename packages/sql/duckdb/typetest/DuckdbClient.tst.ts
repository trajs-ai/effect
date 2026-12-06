import { DuckdbClient, DuckdbCopy, DuckdbInsert } from "@effect/sql-duckdb"
import type { DuckdbAppender } from "@effect/sql-duckdb"
import { Effect, Layer } from "effect"
import type * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import { SqlClient } from "effect/sql"
import type { SqlError } from "effect/sql/SqlError"
import { describe, expect, it } from "tstyche"

const program = Effect.service(DuckdbClient.DuckdbClient).pipe(Effect.asVoid)
const sqlClient = Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient)

describe("DuckdbClient", () => {
  it("is not provided by a SqlClient layer", () => {
    expect(Effect.provide(program, sqlClient)).type.toBe<
      Effect.Effect<void, never, DuckdbClient.DuckdbClient>
    >()
    expect(Layer.provide(Layer.effectDiscard(program), sqlClient)).type.toBe<
      Layer.Layer<never, never, DuckdbClient.DuckdbClient>
    >()
  })

  it("yields a client that is also a SqlClient", () => {
    expect(Effect.service(DuckdbClient.DuckdbClient)).type.toBeAssignableTo<
      Effect.Effect<DuckdbClient.DuckdbClient & SqlClient.SqlClient, never, DuckdbClient.DuckdbClient>
    >()
  })

  it("rejects incorrect requirement annotations", () => {
    expect<Effect.Effect<void, never, SqlClient.SqlClient>>().type.not.toBeAssignableFrom(program)
    expect<Effect.Effect<void, never, DuckdbClient.DuckdbClient>>().type.not.toBeAssignableFrom(
      Effect.service(SqlClient.SqlClient).pipe(Effect.asVoid)
    )
  })

  it("requires Scope and Reactivity to make a client", () => {
    expect(DuckdbClient.make({ filename: ":memory:" })).type.toBe<
      Effect.Effect<
        DuckdbClient.DuckdbClient & SqlClient.SqlClient,
        SqlError,
        Scope.Scope | Reactivity.Reactivity
      >
    >()
  })

  it("types insertQuery results from the generic row parameter", () => {
    const client = {} as DuckdbClient.DuckdbClient
    expect(client.insertQuery<{ id: number }>({ table: "t", values: [{ id: 1 }] })).type.toBe<
      Effect.Effect<ReadonlyArray<{ id: number }>, SqlError>
    >()
  })

  it("types the write helpers and rejects a foreign client for copyFrom", () => {
    const client = {} as DuckdbClient.DuckdbClient

    expect(DuckdbCopy.copyFrom).type.not.toBeCallableWith(
      {} as SqlClient.SqlClient,
      { table: "t", from: "/tmp/in.csv" }
    )
    expect(DuckdbCopy.copyFrom(client, { table: "t", from: "/tmp/in.csv" })).type.toBe<
      Effect.Effect<void, SqlError>
    >()

    expect(DuckdbInsert.insertQuery({ table: "t", values: [{ id: 1 }], returning: ["id"] })).type.toBe<
      DuckdbInsert.DuckdbInsertStatement
    >()
    expect(DuckdbInsert.insertQuery).type.not.toBeCallableWith({
      table: "t",
      values: [{ id: 1 }],
      returning: "id"
    })

    expect(client.withAppender("t", () => Effect.void)).type.toBe<
      Effect.Effect<void, DuckdbAppender.DuckdbAppenderError | SqlError>
    >()
  })

  it("types the attach configuration", () => {
    const config: DuckdbClient.DuckdbClientConfig = {
      attach: [{
        alias: "remote",
        url: "quack:127.0.0.1:9494",
        type: "quack",
        options: { token: "secret", read_only: true }
      }]
    }
    expect(config.attach).type.toBe<
      ReadonlyArray<{
        readonly alias: string
        readonly url: string
        readonly type?: "duckdb" | "sqlite" | "postgres" | "mysql" | "iceberg" | "delta" | "quack" | undefined
        readonly options?: Readonly<Record<string, string | number | boolean>> | undefined
      }> | undefined
    >()
  })
})
