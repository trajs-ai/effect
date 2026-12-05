/**
 * Scoped DuckDB fixtures shared by every test in `@effect/sql-duckdb`.
 *
 * **Details**
 *
 * All fixtures acquire their resources with `Effect.acquireRelease` and rely on
 * the `Scope` that `it.effect` / `it.live` create for each test. That means a
 * test body never wraps itself in `Effect.scoped`: it yields a fixture and the
 * runner releases connections, instances and temporary directories when the
 * test ends. Pass `{ buildPerTest: true }` to `it.layer` when a suite needs a
 * fresh database per test instead of one shared in-memory database.
 *
 * Use {@link memoryClient} for behavior that does not depend on persistence,
 * {@link fileClient} for persistence, WAL and multi-process scenarios, and
 * {@link rawConnection} for driver-level features the SQL client does not wrap
 * (appenders, `interrupt`, result readers).
 *
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import { DuckdbClient } from "@effect/sql-duckdb"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import type * as SqlClient from "effect/sql/SqlClient"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * A DuckDB client that is also a generic `SqlClient`.
 *
 * @since 4.0.0
 */
export type TestClient = DuckdbClient.DuckdbClient & SqlClient.SqlClient

/**
 * Client options without `filename`; fixtures own the database path.
 *
 * @since 4.0.0
 */
export type TestClientOptions = Omit<DuckdbClient.DuckdbClientConfig, "filename">

/**
 * A temporary database directory and the database file inside it.
 *
 * @since 4.0.0
 */
export interface TempDatabase {
  readonly directory: string
  readonly filename: string
}

const connectionError = (message: string, cause: unknown): SqlError =>
  new SqlError({
    reason: new ConnectionError({ message, operation: "connect", cause })
  })

/**
 * Creates a fresh in-memory client. In-memory databases are never shared
 * between clients, so each caller sees an isolated database.
 *
 * @since 4.0.0
 */
export const memoryClient = (
  options: TestClientOptions = {}
): Effect.Effect<TestClient, SqlError, Scope.Scope> =>
  DuckdbClient.make({ filename: ":memory:", ...options }).pipe(
    Effect.provide(Reactivity.layer)
  )

/**
 * Layer form of {@link memoryClient}, for `it.layer` suites that can share one
 * database across their tests.
 *
 * @since 4.0.0
 */
export const memoryClientLayer = (
  options: TestClientOptions = {}
): Layer.Layer<DuckdbClient.DuckdbClient | SqlClient.SqlClient, SqlError> =>
  DuckdbClient.layer({ filename: ":memory:", ...options })

/**
 * Creates a temporary directory that is removed recursively when the scope
 * ends, together with the path of a database file inside it.
 *
 * @since 4.0.0
 */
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

/**
 * Creates a file-backed client in a temporary directory. The directory is
 * removed when the scope ends, after the client has closed its instance.
 *
 * @since 4.0.0
 */
export const fileClient = (
  options: TestClientOptions = {}
): Effect.Effect<{ readonly client: TestClient; readonly database: TempDatabase }, SqlError, Scope.Scope> =>
  Effect.flatMap(tempDatabase(), (database) =>
    DuckdbClient.make({ ...options, filename: database.filename }).pipe(
      Effect.provide(Reactivity.layer),
      Effect.map((client) => ({ client, database }))
    ))

/**
 * Runs `f` with a fresh in-memory client that is closed at the end of the
 * enclosing scope.
 *
 * @since 4.0.0
 */
export const withClient = <A, E, R>(
  f: (client: TestClient) => Effect.Effect<A, E, R>,
  options: TestClientOptions = {}
): Effect.Effect<A, E | SqlError, R | Scope.Scope> => Effect.flatMap(memoryClient(options), f)

/**
 * Runs `f` with a file-backed client and its temporary database, both released
 * at the end of the enclosing scope.
 *
 * @since 4.0.0
 */
export const withFileClient = <A, E, R>(
  f: (client: TestClient, database: TempDatabase) => Effect.Effect<A, E, R>,
  options: TestClientOptions = {}
): Effect.Effect<A, E | SqlError, R | Scope.Scope> =>
  Effect.flatMap(fileClient(options), ({ client, database }) => f(client, database))

/**
 * Opens a raw `@duckdb/node-api` connection, plus the instance that owns it,
 * and closes both when the scope ends. Use this for driver features the SQL
 * client does not wrap: appenders, `interrupt`, streaming readers and
 * instance-level configuration.
 *
 * @since 4.0.0
 */
export const rawConnection = (
  filename = ":memory:",
  options?: Record<string, string>
): Effect.Effect<Duckdb.DuckDBConnection, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const instance = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => Duckdb.DuckDBInstance.create(filename, options),
        catch: (cause) => connectionError("Duckdb test fixture: Failed to open the database", cause)
      }),
      (instance) => Effect.sync(() => instance.closeSync())
    )
    return yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => instance.connect(),
        catch: (cause) => connectionError("Duckdb test fixture: Failed to open a connection", cause)
      }),
      (connection) => Effect.sync(() => connection.disconnectSync())
    )
  })

/**
 * Runs `f` with a raw in-memory connection.
 *
 * @since 4.0.0
 */
export const withRawConnection = <A, E, R>(
  f: (connection: Duckdb.DuckDBConnection) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError, R | Scope.Scope> => Effect.flatMap(rawConnection(), f)

/**
 * Runs `f` with a raw connection to the given database file. The caller owns
 * the file; this fixture only closes the instance and connection.
 *
 * @since 4.0.0
 */
export const withRawFileConnection = <A, E, R>(
  filename: string,
  f: (connection: Duckdb.DuckDBConnection) => Effect.Effect<A, E, R>
): Effect.Effect<A, E | SqlError, R | Scope.Scope> => Effect.flatMap(rawConnection(filename), f)
