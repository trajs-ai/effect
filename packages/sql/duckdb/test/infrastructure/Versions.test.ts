import duckdb from "@duckdb/node-api"
import { assert, it } from "@effect/vitest"
import { createRequire } from "node:module"
import { DUCKDB_VERSION_STRING, NODE_API_VERSION } from "../utils/Versions.ts"

const require = createRequire(import.meta.url)
const packageJson = require("../../package.json") as {
  readonly dependencies: Record<string, string>
}
const nodeApiPackageJson = require("@duckdb/node-api/package.json") as {
  readonly version: string
}

it("pins the DuckDB engine version", () => {
  assert.strictEqual(duckdb.version(), DUCKDB_VERSION_STRING)
})

it("pins @duckdb/node-api to an exact version", () => {
  assert.strictEqual(packageJson.dependencies["@duckdb/node-api"], NODE_API_VERSION)
  assert.strictEqual(nodeApiPackageJson.version, NODE_API_VERSION)
})
