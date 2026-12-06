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
const readJson = async <A>(relative: string): Promise<A> => JSON.parse(await read(relative)) as A

const PACKAGE = "@effect/sql-duckdb"
const PIN = /^\d+\.\d+\.\d+(?:-r\.\d+)?$/

describe("@effect/sql-duckdb release registration", () => {
  it("is registered in every repository-level package index", async () => {
    const rootPackage = await readJson<{ readonly scripts?: Record<string, string> }>("package.json")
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
    assert.match(
      await read("vitest.config.ts"),
      /project\(\s*"@effect\/sql-duckdb",\s*"packages\/sql\/duckdb"/,
      "vitest.config.ts must register the @effect/sql-duckdb project"
    )
    assert.include(await read("README.md"), "(packages/sql/duckdb)")
  })

  it("belongs to the Changesets fixed group and ships a changeset", async () => {
    const config = await readJson<{ readonly fixed?: ReadonlyArray<ReadonlyArray<string>> }>(".changeset/config.json")
    const fixed = (config.fixed ?? []).flat() as ReadonlyArray<string>
    assert.include(fixed, PACKAGE)

    const files = (await fs.readdir(path.join(repoRoot, ".changeset"))).filter((file) => file.endsWith(".md"))
    const bodies = await Promise.all(files.map((file) => fs.readFile(path.join(repoRoot, ".changeset", file), "utf8")))
    const hasChangeset = bodies.some((body) => body.includes(`"${PACKAGE}"`))
    assert.isTrue(hasChangeset, `.changeset must contain an entry for ${PACKAGE}`)
  })

  it("pins the native client and matches the fixed-group version", async () => {
    const manifest = await readJson<{
      readonly version: string
      readonly dependencies?: Record<string, string>
      readonly files: ReadonlyArray<string>
    }>("packages/sql/duckdb/package.json")
    const pin = manifest.dependencies?.["@duckdb/node-api"]
    assert.isString(pin)
    assert.match(pin ?? "", PIN, "@duckdb/node-api must be an exact version, not a range")

    const effectManifest = await readJson<{ readonly version: string }>("packages/effect/package.json")
    assert.strictEqual(
      manifest.version,
      effectManifest.version,
      "the package version must match effect, because they are published as a fixed group"
    )
  })

  it("ships the documentation directory with the package", async () => {
    const manifest = await readJson<{ readonly files: ReadonlyArray<string> }>("packages/sql/duckdb/package.json")
    assert.include(manifest.files, "docs/**/*.md", "package.json files must publish docs/**/*.md")
    assert.isTrue(
      await fs.access(path.join(packageRoot, "docs", "README.md")).then(() => true, () => false),
      "docs/README.md must exist as the documentation index"
    )
    // Link resolution, including the README -> docs links, is checked by
    // test/docs/Links.test.ts.
  })
})
