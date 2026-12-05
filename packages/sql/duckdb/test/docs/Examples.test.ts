/**
 * Executable documentation gate for `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * `README.md` and `docs/*.md` are what a user reads, so every TypeScript block
 * that claims to be a complete program must be the program the suite runs. A
 * document embeds one with an `<!-- example: examples/x.ts -->` marker followed
 * by a fenced `ts` block. This test:
 *
 * 1. requires every `ts` block in `README.md` to be a marked example, so no
 *    block can drift out of the executable set;
 * 2. requires each marked block to be byte-identical to the file it names, so
 *    a document cannot show code that is not the code under test;
 * 3. requires every file in `examples/` to be embedded exactly once, so an
 *    example cannot be added without being documented or documented twice;
 * 4. imports every example module and runs its exported `program` against a
 *    real in-memory DuckDB.
 *
 * The repository's doctest runner (`pnpm doctest`) covers JSDoc examples in
 * `src/`; this file covers the Markdown documents, which that runner does not
 * read.
 *
 * @since 4.0.0
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import * as fs from "node:fs/promises"
import * as path from "node:path"
import { pathToFileURL } from "node:url"

const packageRoot = path.join(import.meta.dirname, "../..")
const docsRoot = path.join(packageRoot, "docs")
const examplesRoot = path.join(packageRoot, "examples")

const EXAMPLE_MARKER = /<!-- example: (examples\/[a-z-]+\.ts) -->\n+```ts\n([\s\S]*?)```/g

const documents = async (): Promise<ReadonlyArray<{ readonly file: string; readonly content: string }>> => {
  const docs = (await fs.readdir(docsRoot)).filter((file) => file.endsWith(".md")).map((file) => `docs/${file}`)
  const files = ["README.md", ...docs.sort()]
  return Promise.all(files.map(async (file) => ({
    file,
    content: await fs.readFile(path.join(packageRoot, file), "utf8")
  })))
}

const examples = (documents: ReadonlyArray<{ readonly content: string }>): Map<string, string> => {
  const found = new Map<string, string>()
  for (const document of documents) {
    for (const match of document.content.matchAll(EXAMPLE_MARKER)) {
      assert.isFalse(found.has(match[1]), `${match[1]} is embedded more than once`)
      found.set(match[1], match[2])
    }
  }
  return found
}

const exampleFiles = async (): Promise<ReadonlyArray<string>> =>
  (await fs.readdir(examplesRoot))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => `examples/${file}`)
    .sort()

const typeScriptBlocks = (content: string): number => [...content.matchAll(/^```ts\n/gm)].length

describe("documentation examples", () => {
  it("marks every TypeScript block in README.md as an executable example", async () => {
    const README = (await documents()).find((document) => document.file === "README.md")
    assert.isDefined(README)
    const embedded = [...README.content.matchAll(EXAMPLE_MARKER)].length
    assert.strictEqual(
      embedded,
      typeScriptBlocks(README.content),
      "every ```ts block in README.md must be preceded by `<!-- example: examples/<name>.ts -->`"
    )
  })

  it("embeds every example file exactly once across README.md and docs/", async () => {
    const embedded = examples(await documents())
    assert.deepStrictEqual([...embedded.keys()].sort(), await exampleFiles())
  })

  it("keeps every embedded block byte-identical to its example file", async () => {
    for (const [file, block] of examples(await documents())) {
      const source = await fs.readFile(path.join(packageRoot, file), "utf8")
      assert.strictEqual(block.trim(), source.trim(), `${file} drifted from the block embedded in the documentation`)
    }
  })

  it("runs every example against DuckDB", async () => {
    for (const file of examples(await documents()).keys()) {
      const url = pathToFileURL(path.join(packageRoot, file)).href
      const module = (await import(url)) as { readonly program: Effect.Effect<unknown, unknown> }
      assert.strictEqual(typeof module.program, "object", `${file} must export a \`program\` effect`)
      await Effect.runPromise(module.program)
    }
  })
})
