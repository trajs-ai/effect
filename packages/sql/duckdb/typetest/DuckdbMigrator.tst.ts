import { DuckdbMigrator } from "@effect/sql-duckdb"
import { Effect, type FileSystem, Layer, type Path } from "effect"
import { SqlClient } from "effect/sql"
import type { MigrationError } from "effect/sql/Migrator"
import type { SqlError } from "effect/sql/SqlError"
import { describe, expect, it } from "tstyche"

const loader = DuckdbMigrator.fromRecord({ "1_init": Effect.void })

describe("DuckdbMigrator", () => {
  it("run requires SqlClient, FileSystem and Path", () => {
    expect(DuckdbMigrator.run({ loader })).type.toBe<
      Effect.Effect<
        ReadonlyArray<readonly [id: number, name: string]>,
        MigrationError | SqlError,
        SqlClient.SqlClient | FileSystem.FileSystem | Path.Path
      >
    >()
  })

  it("a SqlClient layer alone does not satisfy the schema dump services", () => {
    const provided = Effect.provide(
      DuckdbMigrator.run({ loader }).pipe(Effect.asVoid),
      Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient)
    )
    expect(provided).type.toBe<
      Effect.Effect<void, MigrationError | SqlError, FileSystem.FileSystem | Path.Path>
    >()
  })

  it("layer carries the same requirements", () => {
    expect(DuckdbMigrator.layer({ loader })).type.toBe<
      Layer.Layer<
        never,
        MigrationError | SqlError,
        SqlClient.SqlClient | FileSystem.FileSystem | Path.Path
      >
    >()
  })
})
