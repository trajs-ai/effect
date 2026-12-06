import * as Duckdb from "@duckdb/node-api"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { resolve } from "node:path"
import type { DuckdbClientConfig } from "../DuckdbClient.ts"
import { classifyError } from "./classify.ts"

/** @internal */
export const instanceOptions = (options: DuckdbClientConfig): Record<string, string> => {
  const merged: Record<string, string> = { ...options.options }
  if (options.threads !== undefined) {
    merged["threads"] = String(options.threads)
  }
  if (options.readOnly !== undefined) {
    merged["access_mode"] = options.readOnly ? "READ_ONLY" : "READ_WRITE"
  }
  if (options.storageCompatibilityVersion !== undefined) {
    merged["storage_compatibility_version"] = options.storageCompatibilityVersion
  }
  return merged
}

/** @internal */
export interface InstanceLease {
  readonly instance: Duckdb.DuckDBInstance
  readonly release: () => void
}

/** @internal */
export class InstanceConfigConflict extends Error {
  readonly filename: string
  readonly keys: ReadonlyArray<string>
  readonly existing: Record<string, string>
  readonly requested: Record<string, string>

  constructor(
    filename: string,
    keys: ReadonlyArray<string>,
    existing: Record<string, string>,
    requested: Record<string, string>
  ) {
    super(
      `database "${filename}" is already open with a different configuration; conflicting options: ${
        keys.map((key) =>
          `${key} (existing ${describeValue(existing[key])}, requested ${describeValue(requested[key])})`
        )
          .join(", ")
      }`
    )
    this.name = "InstanceConfigConflict"
    this.filename = filename
    this.keys = keys
    this.existing = existing
    this.requested = requested
  }
}

interface SharedInstance {
  readonly filename: string
  readonly options: Record<string, string>
  readonly instance: Duckdb.DuckDBInstance
  refs: number
}

const entries = new Map<string, SharedInstance>()
const opening = new Map<string, Promise<SharedInstance>>()

const describeValue = (value: string | undefined): string => value === undefined ? "unset" : JSON.stringify(value)

const isMemory = (filename: string): boolean => filename === "" || filename === ":memory:"

const isUri = (filename: string): boolean =>
  /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(filename) && !/^[a-zA-Z]:[\\/]/.test(filename)

// The driver resolves relative paths against the working directory before it
// looks them up in its cache, so the key does too: `./db.duckdb` and the
// absolute path to it must reach the same instance.
const cacheKey = (filename: string): string => isUri(filename) ? filename : resolve(filename)

const conflictingKeys = (
  existing: Record<string, string>,
  requested: Record<string, string>
): ReadonlyArray<string> =>
  [...new Set([...Object.keys(existing), ...Object.keys(requested)])]
    .filter((key) => existing[key] !== requested[key])
    .sort()

const makeLease = (instance: Duckdb.DuckDBInstance, release: () => void): InstanceLease => {
  let released = false
  return {
    instance,
    release: () => {
      if (released) return
      released = true
      release()
    }
  }
}

const releaseInstance = (entry: SharedInstance): void => {
  entry.refs--
  if (entry.refs > 0) return
  const key = cacheKey(entry.filename)
  if (entries.get(key) === entry) {
    entries.delete(key)
  }
  entry.instance.closeSync()
}

const take = (
  entry: SharedInstance,
  filename: string,
  options: Record<string, string>
): Effect.Effect<InstanceLease, SqlError> => {
  const keys = conflictingKeys(entry.options, options)
  return keys.length > 0
    ? Effect.fail(openFailure(filename, options, new InstanceConfigConflict(filename, keys, entry.options, options)))
    : Effect.sync(() => {
      entry.refs++
      return makeLease(entry.instance, () => releaseInstance(entry))
    })
}

const awaitEntry = (
  opened: Promise<SharedInstance>,
  filename: string,
  options: Record<string, string>
): Effect.Effect<InstanceLease, SqlError> =>
  attempt(() => opened).pipe(
    Effect.mapError((cause) => openFailure(filename, options, cause)),
    Effect.flatMap((entry) => take(entry, filename, options))
  )

class InstanceOpenFailure extends Data.TaggedError("InstanceOpenFailure")<{
  readonly cause: unknown
}> {}

const attempt = <A>(open: () => Promise<A>): Effect.Effect<A, InstanceOpenFailure> =>
  Effect.tryPromise({
    try: open,
    catch: (cause) => new InstanceOpenFailure({ cause })
  })

const isConfigurationConflict = (cause: unknown): boolean =>
  cause instanceof InstanceConfigConflict ||
  (cause instanceof Error && cause.message.includes("same database file with a different configuration"))

const describeOptions = (options: Record<string, string>): string =>
  Object.keys(options).length === 0
    ? "the default configuration"
    : Object.entries(options)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(", ")

const openFailure = (filename: string, options: Record<string, string>, failure: unknown): SqlError => {
  const cause = failure instanceof InstanceOpenFailure ? failure.cause : failure
  if (!isConfigurationConflict(cause)) {
    return new SqlError({
      reason: classifyError(cause, "DuckdbClient: Failed to open the database", "connect", "connection")
    })
  }
  const detail = cause instanceof InstanceConfigConflict
    ? cause.message
    : `DuckDB allows only one configuration per database file in a process and "${filename}" is already open; requested ${
      describeOptions(options)
    }`
  return new SqlError({
    reason: new UnknownError({
      message: `DuckdbClient: Failed to open the database: ${detail}`,
      operation: "connect",
      cause
    })
  })
}

/** @internal */
export const acquire = (
  filename: string,
  options: Record<string, string>
): Effect.Effect<InstanceLease, SqlError> =>
  Effect.suspend(() => {
    if (isMemory(filename)) {
      return attempt(() => Duckdb.DuckDBInstance.create(filename, options)).pipe(
        Effect.map((instance) => makeLease(instance, () => instance.closeSync())),
        Effect.mapError((cause) => openFailure(filename, options, cause))
      )
    }
    const key = cacheKey(filename)
    const existing = entries.get(key)
    if (existing !== undefined) {
      return take(existing, filename, options)
    }
    const pending = opening.get(key)
    if (pending !== undefined) {
      return awaitEntry(pending, filename, options)
    }
    const opened = Duckdb.DuckDBInstance.fromCache(filename, options).then(
      (instance) => {
        const entry: SharedInstance = { filename, options, instance, refs: 0 }
        entries.set(key, entry)
        opening.delete(key)
        return entry
      },
      (cause) => {
        opening.delete(key)
        throw cause
      }
    )
    opening.set(key, opened)
    return awaitEntry(opened, filename, options)
  })
