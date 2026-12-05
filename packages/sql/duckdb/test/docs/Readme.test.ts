/**
 * Executable documentation gate for `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * `README.md` is the only document a new user is guaranteed to read, so every
 * TypeScript block in it must be a complete program that the suite actually
 * runs. The README embeds each example with an `<!-- example: examples/x.ts -->`
 * marker followed by a fenced `ts` block. This test:
 *
 * 1. requires one marker per fenced `ts` block, so no block can drift out of
 *    the executable set;
 * 2. requires the block to be byte-identical to the file it names, so the
 *    README cannot show code that is not the code under test;
 * 3. imports every example module and runs its exported `program` against a
 *    real in-memory DuckDB.
 *
 * The repository's doctest runner (`pnpm doctest`) covers JSDoc examples in
 * `src/`; this file covers the README, which that runner does not read.
 *
 * @since 4.0.0
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

const packageRoot = path.join(import.meta.dirname, "../..")
const readmePath = path.join(packageRoot, "README.md")

/** Examples the issue requires: query, stream, transaction, migration, Appender. */
const REQUIRED_EXAMPLES = [
  "examples/query.ts",
  "examples/stream.ts",
  "examples/transaction.ts",
  "examples/migrate.ts",
  "examples/appender.ts",
  "examples/copy.ts",
  "examples/bulk-insert.ts",
  "examples/errors.ts",
  "examples/attach.ts"
] as const

const readme = (): Promise<string> => fs.readFile(readmePath, "utf8")

const readExamples = (README: string): Map<string, string> => {
  const examples = new Map<string, string>()
  const pattern = /<!-- example: (examples\/[a-z-]+\.ts) -->\n+```ts\n([\s\S]*?)```/g
  for (const match of README.matchAll(pattern)) {
    examples.set(match[1], match[2])
  }
  return examples
}

const fenceCount = (README: string): number => [...README.matchAll(/```ts\n/g)].length

describe("README examples", () => {
  it("marks every TypeScript block as an executable example", async () => {
    const README = await readme()
    const examples = readExamples(README)
    assert.strictEqual(
      examples.size,
      fenceCount(README),
      "every ```ts block in README.md must be preceded by `<!-- example: examples/<name>.ts -->`"
    )
    for (const required of REQUIRED_EXAMPLES) {
      assert.isTrue(examples.has(required), `README.md must embed ${required}`)
    }
  })

  it("keeps every embedded block byte-identical to its example file", async () => {
    const README = await readme()
    for (const [file, block] of readExamples(README)) {
      const source = await fs.readFile(path.join(packageRoot, file), "utf8")
      assert.strictEqual(block.trim(), source.trim(), `${file} drifted from the block embedded in README.md`)
    }
  })

  it("runs every example against DuckDB", async () => {
    const README = await readme()
    for (const file of readExamples(README).keys()) {
      const url = pathToFileURL(path.join(packageRoot, file)).href
      const module = (await import(url)) as { readonly program: Effect.Effect<unknown, unknown> }
      assert.strictEqual(typeof module.program, "object", `${file} must export a \`program\` effect`)
      await Effect.runPromise(module.program)
    }
  })
})
