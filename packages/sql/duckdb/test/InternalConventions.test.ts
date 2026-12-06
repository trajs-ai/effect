/**
 * `src/internal/**` is not public API, so its documentation stays at the
 * `@internal` marker. This suite keeps the visibility boundary from drifting
 * back to public documentation tags that only the published modules may carry.
 */
import { assert, describe, it } from "@effect/vitest"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const internalDirectory = join(import.meta.dirname, "..", "src", "internal")

const files = readdirSync(internalDirectory)
  .filter((file) => file.endsWith(".ts"))
  .sort()

const read = (file: string): string => readFileSync(join(internalDirectory, file), "utf8")

// Declarations that live in `internal/` but belong to the public surface:
// `DuckdbCodecError` and `DuckdbInsertError` are re-exported by their public
// module, while `DuckdbCopyFormat` and `DuckdbAttachConfig` appear in public
// signatures. `@internal` would strip them from the published `.d.ts` under
// `stripInternal` while those public modules still reference them, so they stay
// documented instead of hidden.
const publicSurface = new Set([
  "DuckdbAttachConfig",
  "DuckdbCodecError",
  "DuckdbCopyFormat",
  "DuckdbInsertError"
])

// Tags and section headings reserved for public documentation; `@see` is
// included because an internal note points at a symbol, not at user docs.
const publicDocumentation = /@(category|since|stability|example|see)\b|\*\*Details\*\*/g

const exportName = (line: string): string | undefined => {
  const match =
    /^export (?:declare )?(?:abstract )?(?:const|let|var|function|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/
      .exec(line)
  return match?.[1]
}

const internalExportsOf = (source: string): ReadonlyArray<{ readonly line: number; readonly name: string }> =>
  source.split("\n").flatMap((line, index) => {
    const name = exportName(line)
    return name === undefined || publicSurface.has(name) ? [] : [{ line: index, name }]
  })

describe("internal conventions", () => {
  it("covers every internal module", () => {
    assert.isAtLeast(files.length, 22, "src/internal should still hold its modules")
  })

  it("internal modules carry no public documentation tags", () => {
    for (const file of files) {
      const matches = read(file).match(publicDocumentation)
      assert.isNull(matches, `${file} contains public documentation: ${matches?.join(", ")}`)
    }
  })

  it("every internal-only export is introduced by /** @internal */", () => {
    for (const file of files) {
      const lines = read(file).split("\n")
      for (const { line, name } of internalExportsOf(lines.join("\n"))) {
        const block = /\/\*\*[\s\S]*?\*\/\s*$/.exec(lines.slice(0, line).join("\n"))
        assert.isNotNull(block, `${file}:${line + 1} export "${name}" has no doc comment`)
        assert.include(block[0], "@internal", `${file}:${line + 1} export "${name}" is not marked @internal`)
      }
    }
  })

  it("marks exactly the internal exports, nothing else, as @internal", () => {
    for (const file of files) {
      const source = read(file)
      const markers = source.match(/@internal\b/g) ?? []
      assert.strictEqual(
        markers.length,
        internalExportsOf(source).length,
        `${file} should mark each internal export once`
      )
    }
  })

  it("keeps the public-surface exceptions exported and documented", () => {
    const declarations = new Set(
      files.flatMap((file) => read(file).split("\n").flatMap((line) => exportName(line) ?? []))
    )
    for (const name of publicSurface) {
      assert.isTrue(declarations.has(name), `${name} must still be exported from src/internal`)
    }
  })
})
