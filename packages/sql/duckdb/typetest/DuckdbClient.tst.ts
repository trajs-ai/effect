import { DuckdbClient } from "@effect/sql-duckdb"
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
})
