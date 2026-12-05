/**
 * Release-registration gate for `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * Adding a package means touching several places that are easy to miss and
 * hard to notice later: the TypeScript project reference, the test path
 * aliases, the Vitest project matrix, the Changesets fixed group, the root
 * README package table and the root scripts. This test turns that checklist
 * into a build failure instead of a review comment.
 *
 * It also pins the two version rules the package depends on:
 *
 * - `@duckdb/node-api` is an exact version, because the native bindings are
 *   released in lockstep with the engine and must not float;
 * - the package version matches `effect`, because the workspace publishes
 *   these packages as one fixed group.
 *
 * @since 4.0.0
 */
import { assert, describe, it } from "@effect/vitest"
import * as fs from "node:fs/promises"
import * as path from "node:path"

const packageRoot = path.join(import.meta.dirname, "../..")
const repoRoot = path.join(packageRoot, "../../..")

const read = (relative: string): Promise<string> => fs.readFile(path.join(repoRoot, relative), "utf8")
const readJson = async (relative: string): Promise<any> => JSON.parse(await read(relative))

const PACKAGE = "@effect/sql-duckdb"
const PIN = /^\d+\.\d+\.\d+(?:-r\.\d+)?$/

describe("@effect/sql-duckdb release registration", () => {
  it("is registered in every repository-level package index", async () => {
    const rootPackage = await readJson("package.json")
    for (const script of ["test:duckdb", "coverage:duckdb", "bench:duckdb"]) {
      assert.isString(rootPackage.scripts?.[script], `root package.json is missing the ${script} script`)
    }

    assert.include(await read("tsconfig.packages.json"), '"packages/sql/duckdb"')
    assert.include(await read("tsconfig.tests.json"), `"${PACKAGE}": ["./packages/sql/duckdb/src/index.ts"]`)
    assert.include(
      await read("tsconfig.tests.json"),
      '"./packages/sql/duckdb/examples/**/*.ts"',
      "the executable README examples must be part of the test TypeScript project"
    )
    assert.include(await read("vitest.config.ts"), `project("${PACKAGE}", "packages/sql/duckdb")`)
    assert.include(await read("README.md"), "(packages/sql/duckdb)")
  })

  it("belongs to the Changesets fixed group and ships a changeset", async () => {
    const config = await readJson(".changeset/config.json")
    const fixed = (config.fixed ?? []).flat() as ReadonlyArray<string>
    assert.include(fixed, PACKAGE)

    const files = (await fs.readdir(path.join(repoRoot, ".changeset"))).filter((file) => file.endsWith(".md"))
    const bodies = await Promise.all(files.map((file) => fs.readFile(path.join(repoRoot, ".changeset", file), "utf8")))
    const hasChangeset = bodies.some((body) => body.includes(`"${PACKAGE}"`))
    assert.isTrue(hasChangeset, `.changeset must contain an entry for ${PACKAGE}`)
  })

  it("pins the native client and matches the fixed-group version", async () => {
    const manifest = await readJson("packages/sql/duckdb/package.json")
    const pin = manifest.dependencies?.["@duckdb/node-api"]
    assert.isString(pin)
    assert.match(pin, PIN, "@duckdb/node-api must be an exact version, not a range")

    const effectManifest = await readJson("packages/effect/package.json")
    assert.strictEqual(
      manifest.version,
      effectManifest.version,
      "the package version must match effect, because they are published as a fixed group"
    )
  })

  it("publishes every document the README links to", async () => {
    const readme = await fs.readFile(path.join(packageRoot, "README.md"), "utf8")
    const links = new Set(
      [...readme.matchAll(/\]\(\.\/([A-Za-z0-9._-]+\.md)\)/g)].map((match) => match[1])
    )
    assert.isAbove(links.size, 0, "the README must link to the package documents")

    const manifest = await readJson("packages/sql/duckdb/package.json")
    const files = manifest.files as ReadonlyArray<string>
    for (const link of links) {
      await fs.access(path.join(packageRoot, link))
      assert.include(files, link, `package.json files must publish ${link}`)
    }
  })
})
