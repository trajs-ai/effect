/**
 * Fixtures shared by the `@effect/sql-duckdb` suite.
 *
 * Every fixture acquires its resources with `Effect.acquireRelease` and relies
 * on the `Scope` that `it.effect` creates for the test, so a test body never
 * opens its own scope. Use `withClient` for behavior that does not depend on
 * persistence, `withFileClient` when a second client must see the same file,
 * and `rawConnection` for driver features the SQL client does not wrap.
 */
import * as Duckdb from "@duckdb/node-api"
import { DuckdbClient } from "@effect/sql-duckdb"
import { assert } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import type * as SqlClient from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** A DuckDB client that is also a generic `SqlClient`. */
export type TestClient = DuckdbClient.DuckdbClient & SqlClient.SqlClient

/** Client options; `withClient` defaults `filename` to an in-memory database. */
export type TestClientOptions = DuckdbClient.DuckdbClientConfig

/** A temporary directory and the database file inside it. */
export interface TempDatabase {
  readonly directory: string
  readonly filename: string
}

/** Creates a fresh in-memory client, isolated from every other client. */
export const memoryClient = (
  options: TestClientOptions = {}
): Effect.Effect<TestClient, SqlError, Scope.Scope> =>
  DuckdbClient.make({ filename: ":memory:", ...options }).pipe(Effect.provide(Reactivity.layer))

/** Runs `f` with a fresh in-memory client that closes when the scope ends. */
export const withClient = <A, E, R>(
  f: (client: TestClient) => Effect.Effect<A, E, R>,
  options: TestClientOptions = {}
): Effect.Effect<A, E | SqlError, R | Scope.Scope> => Effect.flatMap(memoryClient(options), f)

/** Creates a temporary directory removed with its database file when the scope ends. */
export const tempDatabase = (
  prefix = "effect-sql-duckdb-"
): Effect.Effect<TempDatabase, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const directory = await mkdtemp(join(tmpdir(), prefix))
      return { directory, filename: join(directory, "test.duckdb") }
    }),
    (database) => Effect.promise(() => rm(database.directory, { recursive: true, force: true }))
  )

/** Runs `f` with a file-backed client and its temporary database. */
export const withFileClient = <A, E, R>(
  f: (client: TestClient, database: TempDatabase) => Effect.Effect<A, E, R>,
  options: TestClientOptions = {}
): Effect.Effect<A, E | SqlError, R | Scope.Scope> =>
  Effect.flatMap(tempDatabase(), (database) =>
    Effect.flatMap(
      DuckdbClient.make({ ...options, filename: database.filename }).pipe(Effect.provide(Reactivity.layer)),
      (client) => f(client, database)
    ))

/** Opens a raw driver connection, closed when the scope ends. */
export const rawConnection = (
  filename = ":memory:",
  options?: Record<string, string>
): Effect.Effect<Duckdb.DuckDBConnection, never, Scope.Scope> =>
  Effect.gen(function*() {
    const instance = yield* Effect.acquireRelease(
      Effect.promise(() => Duckdb.DuckDBInstance.create(filename, options)),
      (instance) => Effect.sync(() => instance.closeSync())
    )
    return yield* Effect.acquireRelease(
      Effect.promise(() => instance.connect()),
      (connection) => Effect.sync(() => connection.disconnectSync())
    )
  })

/** Asserts the full row set with `deepStrictEqual`. */
export const assertRows = (
  actual: ReadonlyArray<unknown>,
  expected: ReadonlyArray<unknown>,
  message = "rows"
): void => {
  assert.deepStrictEqual(actual, expected, message)
}

/** The shape a classified `SqlError` must have. */
export interface ExpectedSqlError {
  readonly reason: string
  readonly retryable: boolean
  readonly messageIncludes?: string
}

/** Asserts a `SqlError`'s reason, retry policy and message. */
export const assertSqlError = (
  error: SqlError,
  expected: ExpectedSqlError,
  message?: string
): void => {
  assert.strictEqual(error._tag, "SqlError", message ?? "expected a SqlError")
  assert.strictEqual(error.reason._tag, expected.reason, message ?? "SqlError reason")
  assert.strictEqual(error.isRetryable, expected.retryable, message ?? "SqlError.isRetryable")
  if (expected.messageIncludes !== undefined) {
    assert.include(String(error.message), expected.messageIncludes, message ?? "SqlError message")
  }
}

/** Counts the rows of `table`, as an integer. */
export const countRows = (
  client: Pick<TestClient, "unsafe">,
  table: string
): Effect.Effect<number, SqlError> =>
  Effect.map(
    client.unsafe<{ readonly n: number }>(`select count(*)::integer as n from ${table}`),
    (rows) => rows[0].n
  )
