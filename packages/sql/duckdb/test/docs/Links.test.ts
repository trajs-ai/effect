/**
 * Link and layout gate for the DuckDB documentation.
 *
 * **Details**
 *
 * The extra documentation lives in `docs/`, with `docs/README.md` as the index
 * and `README.md` linking into it. Moving a document or renaming a heading is
 * cheap; finding every stale reference by hand is not, so this test fails the
 * build when:
 *
 * 1. a relative link in `README.md` or `docs/*.md` points at a missing file;
 * 2. a link with a `#fragment` points at a heading that does not exist;
 * 3. a document is not reachable from the index or the README;
 * 4. a published document is missing from the `package.json` `files` list;
 * 5. a topic document is left in the package root instead of `docs/`.
 *
 * External links are not fetched: the gate is about this repository, and the
 * suite must pass offline.
 *
 * @since 4.0.0
 */
import { assert, describe, it } from "@effect/vitest"
import * as fs from "node:fs/promises"
import * as path from "node:path"

const packageRoot = path.join(import.meta.dirname, "../..")
const docsRoot = path.join(packageRoot, "docs")

const LINK = /\[[^\]]*\]\(([^)\s]+)\)/g

const read = (relative: string): Promise<string> => fs.readFile(path.join(packageRoot, relative), "utf8")

const documentPaths = async (): Promise<ReadonlyArray<string>> => {
  const docs = (await fs.readdir(docsRoot)).filter((file) => file.endsWith(".md")).map((file) => `docs/${file}`)
  return ["README.md", ...docs.sort()]
}

/** GitHub-style heading slug, with the leading backticks and punctuation removed. */
const slug = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")

const headings = (content: string): Set<string> =>
  new Set(
    [...content.matchAll(/^#{1,6}\s+(.*)$/gm)]
      .map((match) => slug(match[1]))
      .flatMap((value) => [value, value.replace(/-+/g, "-")])
  )

const isPublished = (file: string, files: ReadonlyArray<string>): boolean =>
  files.some((entry) =>
    entry === file ||
    (entry.endsWith("/**/*.md") && file.startsWith(entry.slice(0, -"**/*.md".length))) ||
    (entry.endsWith("/**/*") && file.startsWith(entry.slice(0, -"**/*".length)))
  )

describe("documentation links and layout", () => {
  it("resolves every relative link and heading fragment", async () => {
    const documents = await Promise.all(
      (await documentPaths()).map(async (file) => ({ file, content: await read(file) }))
    )
    for (const { file, content } of documents) {
      for (const match of content.matchAll(LINK)) {
        const target = match[1]
        if (/^(?:https?:|mailto:|tel:)/.test(target)) continue
        const [relative, fragment] = target.split("#")
        const targetFile = relative === ""
          ? file
          : path.posix.normalize(path.posix.join(path.posix.dirname(file), relative))
        await fs.access(path.join(packageRoot, targetFile))
        if (fragment !== undefined) {
          const targetContent = targetFile === file ? content : await read(targetFile)
          assert.isTrue(
            headings(targetContent).has(fragment),
            `${file}: link ${target} points at a missing heading`
          )
        }
      }
    }
  })

  it("reaches every document from the README or the index", async () => {
    const linked = new Set<string>()
    for (const file of ["README.md", "docs/README.md"]) {
      for (const match of (await read(file)).matchAll(LINK)) {
        const target = match[1].split("#")[0]
        if (target === "" || /^(?:https?:|mailto:|tel:)/.test(target)) continue
        linked.add(path.posix.normalize(path.posix.join(path.posix.dirname(file), target)))
      }
    }
    for (const file of await documentPaths()) {
      if (file === "README.md" || file === "docs/README.md") continue
      assert.isTrue(linked.has(file), `${file} is not linked from README.md or docs/README.md`)
    }
  })

  it("publishes every document in package.json", async () => {
    const manifest = JSON.parse(await read("package.json")) as { readonly files: ReadonlyArray<string> }
    for (const file of await documentPaths()) {
      if (file === "README.md") continue
      assert.isTrue(isPublished(file, manifest.files), `package.json files must publish ${file}`)
    }
  })

  it("keeps topic documents out of the package root", async () => {
    const root = (await fs.readdir(packageRoot)).filter((file) => file.endsWith(".md")).sort()
    assert.deepStrictEqual(root, ["README.md"], "the package root keeps only README.md; move other documents to docs/")
  })
})
