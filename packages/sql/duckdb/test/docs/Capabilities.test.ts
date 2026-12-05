/**
 * Integrity gate for `CAPABILITIES.md`.
 *
 * **Details**
 *
 * The capability matrix is the acceptance artifact for "DuckDB 2.0 capability
 * → driver support status": every supported or partially supported row has to
 * cite evidence that exists, and every DuckDB 2.0 upgrade-check item from the
 * knowledge base has to appear as its own row. Without this test the matrix is
 * prose that can silently rot; with it, a row that cites a deleted test file
 * or a capability that lost its coverage fails the build.
 *
 * Row contract:
 *
 * - the second cell is the status: `supported`, `partial` or `not supported`;
 * - a `supported` / `partial` row cites at least one backticked path relative
 *   to the package root, and that path must exist;
 * - the upgrade checklist uses the stable ids `U1` … `U16`.
 *
 * @since 4.0.0
 */
import { assert, describe, it } from "@effect/vitest"
import * as fs from "node:fs/promises"
import * as path from "node:path"

const packageRoot = path.join(import.meta.dirname, "../..")
const capabilitiesPath = path.join(packageRoot, "CAPABILITIES.md")
const STATUSES = new Set(["supported", "partial", "not supported"])
const EVIDENCE_PATH = /`([^`\s]+\/[^`\s]+|README\.md|TYPES\.md|ERRORS\.md|TRANSACTIONS\.md|MIGRATIONS\.md|REMOTE\.md|TESTING\.md)`/g

interface Row {
  readonly id: string
  readonly status: string
  readonly evidence: string
  readonly line: number
}

const rows = (content: string): ReadonlyArray<Row> => {
  const result: Array<Row> = []
  for (const [index, line] of content.split("\n").entries()) {
    if (!line.startsWith("|")) continue
    const cells = line.slice(1, -1).split("|").map((cell) => cell.trim())
    if (cells.length < 3) continue
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue
    if (cells[0] === "Capability" || cells[0] === "Item") continue
    result.push({ id: cells[0].split(/\s+/)[0], status: cells[1], evidence: cells[2], line: index + 1 })
  }
  return result
}

const existing = async (candidate: string): Promise<boolean> => {
  try {
    await fs.access(path.join(packageRoot, candidate))
    return true
  } catch {
    return false
  }
}

describe("CAPABILITIES.md", () => {
  it("exists and declares every row with a known status", async () => {
    const content = await fs.readFile(capabilitiesPath, "utf8")
    const tableRows = rows(content)
    assert.isAbove(tableRows.length, 0, "CAPABILITIES.md must contain at least one table row")
    for (const row of tableRows) {
      assert.isTrue(STATUSES.has(row.status), `line ${row.line}: unknown status ${JSON.stringify(row.status)}`)
    }
  })

  it("cites existing evidence for every supported or partial capability", async () => {
    const content = await fs.readFile(capabilitiesPath, "utf8")
    for (const row of rows(content)) {
      if (row.status === "not supported") continue
      const cited = [...row.evidence.matchAll(EVIDENCE_PATH)].map((match) => match[1])
      assert.isAbove(cited.length, 0, `line ${row.line} (${row.id}): status ${row.status} needs a cited path`)
      for (const candidate of cited) {
        assert.isTrue(await existing(candidate), `line ${row.line} (${row.id}): cited path ${candidate} does not exist`)
      }
    }
  })

  it("covers all sixteen DuckDB 2.0 upgrade checks from the knowledge base §10", async () => {
    const content = await fs.readFile(capabilitiesPath, "utf8")
    const ids = new Set(rows(content).map((row) => row.id))
    for (let item = 1; item <= 16; item++) {
      assert.isTrue(ids.has(`U${item}`), `CAPABILITIES.md is missing upgrade check U${item}`)
    }
  })
})
