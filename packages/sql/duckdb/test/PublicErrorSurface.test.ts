/**
 * The public surface of `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * DuckDB 2.0.1 exposes no structured error fields, so the driver classifies
 * failures by parsing the engine's `<Category> Error:` text. That parsing is
 * tied to one engine version and stays internal: the package publishes
 * `SqlError` / `SqlErrorReason` from `effect/sql/SqlError`, and nothing else.
 *
 * The module also gates the export closure from TRAJS-34: internal details that
 * used to be reachable only because of a wildcard re-export (statement
 * builders, the raw connection adapter, the codec internals, the raw appender
 * escape hatches) must not come back. A symbol listed here is either renamed
 * into `src/internal/` or deleted; it is never re-exported from a public
 * module.
 *
 * @since 4.0.0
 */
import * as Duckdb from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"

describe("public error surface", () => {
  it.effect("does not publish the engine text parser", () =>
    Effect.sync(() => {
      for (const name of ["DuckdbError", "parseMessage", "classifyError", "sanitizeSql", "REDACTED_LITERAL"]) {
        assert.notProperty(Duckdb, name, `the package must not export ${name}`)
      }
    }))

  it.effect("keeps the error namespace off the client and connection modules", () =>
    Effect.sync(() => {
      for (const namespace of [Duckdb.DuckdbClient, Duckdb.DuckdbTypeCodec]) {
        for (const name of ["classifyError", "parseMessage", "sanitizeSql", "DuckdbError"]) {
          assert.notProperty(namespace, name, `the module must not export ${name}`)
        }
      }
    }))
})

describe("public export closure", () => {
  const removed: ReadonlyArray<readonly [string, object]> = [
    ["DuckdbClient", Duckdb.DuckdbClient],
    ["DuckdbPool", Duckdb.DuckdbPool],
    ["DuckdbInsert", Duckdb.DuckdbInsert],
    ["DuckdbCopy", Duckdb.DuckdbCopy],
    ["DuckdbAppender", Duckdb.DuckdbAppender],
    ["DuckdbTypeCodec", Duckdb.DuckdbTypeCodec]
  ].map(([name, module]) => [name, module] as const)

  const forbidden: Readonly<Record<string, ReadonlyArray<string>>> = {
    // The client module wires the driver; it no longer re-exports the pool,
    // the attach statement builder or the connection adapter.
    DuckdbClient: [
      "attachStatement",
      "makeConnection",
      "DuckdbConnection",
      "DuckdbConnectionProvider",
      "DuckdbConnectionStrategy",
      "serializedConnections",
      "pooledConnections",
      "makeCompiler"
    ],
    // The strategy functions keep their contract types, but the provider they
    // return is an implementation detail of this driver.
    DuckdbPool: ["DuckdbConnectionProvider"],
    // Builders throw `DuckdbInsertError`, which the client turns into a
    // `SqlError`; identifier quoting lives in `internal/sql`.
    DuckdbInsert: ["escapeIdentifier", "escapeString", "DuckdbInsertConflict"],
    // `copyFromQuery` is the internal half of `copyFrom`; only the client
    // entry point is public.
    DuckdbCopy: ["copyFromQuery", "DuckdbCopyStatement", "DuckdbCopyError", "DuckdbCopyFormat"],
    // Raw-connection appenders are escape hatches over `@duckdb/node-api`
    // types; the supported path is `client.withAppender`.
    DuckdbAppender: [
      "makeAppender",
      "fromInstance",
      "withAppender",
      "withClientAppender",
      "DuckdbAppenderRow",
      "DuckdbAppenderErrorReason"
    ],
    // `decodeValue` and `inferValueType` are internals of `encodeValue`.
    DuckdbTypeCodec: ["decodeValue", "inferValueType"]
  }

  it.effect("keeps internal details out of every public module", () =>
    Effect.sync(() => {
      for (const [name, module] of removed) {
        for (const symbol of forbidden[name]) {
          assert.notProperty(module, symbol, `${name}.${symbol} must not be public`)
        }
      }
    }))

  it.effect("does not publish a connection module", () =>
    Effect.sync(() => {
      assert.notProperty(Duckdb, "DuckdbConnection", "the connection adapter is internal")
    }))

  it.effect("keeps the documented entry points reachable", () =>
    Effect.sync(() => {
      assert.property(Duckdb.DuckdbClient, "make")
      assert.property(Duckdb.DuckdbClient, "layer")
      assert.property(Duckdb.DuckdbClient, "layerConfig")
      assert.property(Duckdb.DuckdbPool, "serializedConnections")
      assert.property(Duckdb.DuckdbPool, "pooledConnections")
      assert.property(Duckdb.DuckdbInsert, "insertQuery")
      assert.property(Duckdb.DuckdbInsert, "DuckdbInsertError")
      assert.property(Duckdb.DuckdbCopy, "copyFrom")
      assert.property(Duckdb.DuckdbAppender, "DuckdbAppenderError")
      assert.property(Duckdb.DuckdbMigrator, "run")
      assert.property(Duckdb.DuckdbMigrator, "layer")
      assert.property(Duckdb.DuckdbMigrator, "fromFileSystem")
      assert.property(Duckdb.DuckdbTypeCodec, "encodeValue")
      assert.property(Duckdb.DuckdbTypeCodec, "DuckdbCodecError")
    }))
})
