/**
 * Unit coverage for the process-wide instance cache: how a client's typed
 * options are folded into DuckDB instance options, and how conflicts are
 * reported.
 *
 * **Details**
 *
 * The behavioral side of sharing, closing and conflict detection is covered
 * through `DuckdbClient` in `Client.test.ts`; these cases pin the pure option
 * mapping that drives the cache key.
 *
 * @since 4.0.0
 */
import { instanceOptions } from "@effect/sql-duckdb/internal/instance"
import { assert, describe, it } from "@effect/vitest"

describe("instanceOptions", () => {
  it("keeps user options that have no typed shortcut", () => {
    assert.deepStrictEqual(
      instanceOptions({ options: { memory_limit: "1GB", threads: "8" } }),
      { memory_limit: "1GB", threads: "8" }
    )
  })

  it("maps the typed shortcuts onto their DuckDB option names", () => {
    assert.deepStrictEqual(
      instanceOptions({ threads: 2, readOnly: true, storageCompatibilityVersion: "v1.2.0" }),
      { threads: "2", access_mode: "READ_ONLY", storage_compatibility_version: "v1.2.0" }
    )
  })

  it("lets the typed shortcuts win over the same key in options", () => {
    assert.deepStrictEqual(
      instanceOptions({
        options: {
          threads: "8",
          access_mode: "READ_ONLY",
          storage_compatibility_version: "v1.0.0",
          memory_limit: "1GB"
        },
        threads: 2,
        readOnly: false,
        storageCompatibilityVersion: "v1.2.0"
      }),
      {
        threads: "2",
        access_mode: "READ_WRITE",
        storage_compatibility_version: "v1.2.0",
        memory_limit: "1GB"
      }
    )
  })

  it("maps an explicit read-write request to READ_WRITE", () => {
    assert.deepStrictEqual(instanceOptions({ readOnly: false }), { access_mode: "READ_WRITE" })
  })

  it("produces an empty configuration by default", () => {
    assert.deepStrictEqual(instanceOptions({}), {})
  })
})
