/**
 * Layout gate for the `DuckdbClient` module split.
 *
 * **Details**
 *
 * The driver used to keep the service, the connection, the pool and the
 * streaming decoder in one ~1,100-line file. The audit (TRAJS-16, C1) split it
 * by responsibility: `DuckdbConnection.ts` owns one connection and its
 * prepared, unprepared and streaming paths, `DuckdbPool.ts` owns the leasing
 * strategies, and `internal/DuckdbSql.ts` / `internal/DuckdbAttach.ts` own SQL
 * text. These cases fail if the responsibilities drift back into one file, if a
 * moved entry point disappears, or if the barrel `src/index.ts` changes shape.
 *
 * They read the sources and the module value instead of exercising SQL,
 * because the point is the file layout; the behavior of every moved function is
 * covered by the existing integration and unit suites.
 *
 * @since 4.0.0
 */
import { DuckdbTypeCodec } from "@effect/sql-duckdb"
import * as DuckdbClient from "@effect/sql-duckdb/DuckdbClient"
import { assert, describe, it } from "@effect/vitest"
import * as fs from "node:fs/promises"
import * as path from "node:path"

const packageRoot = path.join(import.meta.dirname, "../..")

const readSource = (relative: string): Promise<string> => fs.readFile(path.join(packageRoot, "src", relative), "utf8")

const lineCount = (content: string): number => content.replace(/\n$/, "").split("\n").length

const exists = async (relative: string): Promise<boolean> => {
  try {
    await fs.access(path.join(packageRoot, "src", relative))
    return true
  } catch {
    return false
  }
}

describe("DuckdbClient module split", () => {
  it("keeps each responsibility in its own source file", async () => {
    for (
      const relative of [
        "DuckdbClient.ts",
        "DuckdbConnection.ts",
        "DuckdbPool.ts",
        "internal/DuckdbSql.ts",
        "internal/DuckdbAttach.ts"
      ]
    ) {
      assert.isTrue(await exists(relative), `src/${relative} must exist`)
    }
  })

  it("keeps DuckdbClient.ts under the target size", async () => {
    const client = await readSource("DuckdbClient.ts")
    assert.isAtMost(lineCount(client), 450, "the split must leave only service wiring in DuckdbClient.ts")
  })

  it("exports the connection, pool and SQL text entry points from their new modules", async () => {
    const connection = await readSource("DuckdbConnection.ts")
    assert.match(connection, /export const makeConnection\b/)
    assert.match(connection, /export interface DuckdbConnection\b/)

    const pool = await readSource("DuckdbPool.ts")
    for (const name of ["serializedConnections", "pooledConnections"]) {
      assert.match(pool, new RegExp(`export const ${name}\\b`))
    }
    for (const name of ["DuckdbConnectionProvider", "DuckdbConnectionStrategy", "DuckdbConnectionStrategyOptions"]) {
      assert.match(pool, new RegExp(`export (?:interface|type) ${name}\\b`))
    }

    const sql = await readSource("internal/DuckdbSql.ts")
    for (const name of ["sqlStringLiteral", "sqlIdentifier"]) {
      assert.match(sql, new RegExp(`export const ${name}\\b`))
    }
  })

  it("keeps the public runtime surface of the DuckdbClient module", () => {
    for (
      const name of [
        "TypeId",
        "DuckdbClient",
        "attachStatement",
        "serializedConnections",
        "pooledConnections",
        "make",
        "layer",
        "layerConfig",
        "makeCompiler"
      ]
    ) {
      assert.property(DuckdbClient, name, `DuckdbClient.${name} must stay exported`)
    }
  })

  it("does not expose the duplicate-column helper the driver already owns", () => {
    assert.notProperty(DuckdbTypeCodec, "deduplicatedColumnNames")
  })

  it("keeps the barrel unchanged", async () => {
    const barrel = await readSource("index.ts")
    const namespaces = [...barrel.matchAll(/^export \* as (\w+) from "\.\/(\w+)\.ts"$/gm)]
      .map((match) => `${match[1]}=${match[2]}`)
      .sort()
    assert.deepStrictEqual(namespaces, [
      "DuckdbAppender=DuckdbAppender",
      "DuckdbClient=DuckdbClient",
      "DuckdbConnection=DuckdbConnection",
      "DuckdbCopy=DuckdbCopy",
      "DuckdbError=DuckdbError",
      "DuckdbInsert=DuckdbInsert",
      "DuckdbMigrator=DuckdbMigrator",
      "DuckdbPool=DuckdbPool",
      "DuckdbTypeCodec=DuckdbTypeCodec"
    ])
  })
})
