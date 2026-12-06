/**
 * Shared fixtures, assertions and driver facts for the `@effect/sql-duckdb`
 * suite.
 *
 * **Details**
 *
 * All fixtures acquire their resources with `Effect.acquireRelease` and rely on
 * the `Scope` that `it.effect` / `it.live` create for each test, so a test body
 * never wraps itself in `Effect.scoped`. Use {@link memoryClient} for behavior
 * that does not depend on persistence, {@link fileClient} for persistence, WAL
 * and multi-process scenarios, and {@link rawConnection} for driver-level
 * features the SQL client does not wrap (appenders, `interrupt`, result
 * readers).
 *
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import { DuckdbClient } from "@effect/sql-duckdb"
import { assert } from "@effect/vitest"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import type * as SqlClient from "effect/sql/SqlClient"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import type { Statement as SqlStatement } from "effect/sql/Statement"
import * as Stream from "effect/Stream"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { classifyError } from "../src/internal/classify.ts"

/*
 * Assertion helpers for the `@effect/sql-duckdb` suite.
 *
 * **Details**
 *
 * The helpers below encode the parts of DuckDB behavior that are easy to get
 * subtly wrong: JavaScript representations of DuckDB types, the compiled SQL
 * text and bind order, `SqlError` classification, and stream consumption. They
 * assert with `@effect/vitest`'s `assert` so a failure points at the exact row,
 * column or reason that differs.
 *
 * @since 4.0.0
 */
/**
 * JavaScript representation of a value returned by
 * `DuckDBResultReader.getRowObjectsJS()`.
 *
 * @since 4.0.0
 */
export type JsValueType =
  | "null"
  | "undefined"
  | "boolean"
  | "number"
  | "bigint"
  | "string"
  | "array"
  | "object"
  | "uint8array"
  | "date"

/**
 * Classifies a JavaScript value the way the type tests care about it.
 * `Uint8Array` and `Date` are checked before the generic `object` case.
 *
 * @since 4.0.0
 */
export const jsTypeOf = (value: unknown): JsValueType => {
  if (value === null) return "null"
  if (value === undefined) return "undefined"
  if (value instanceof Uint8Array) return "uint8array"
  if (value instanceof Date) return "date"
  if (Array.isArray(value)) return "array"
  switch (typeof value) {
    case "boolean":
      return "boolean"
    case "number":
      return "number"
    case "bigint":
      return "bigint"
    case "string":
      return "string"
  }
  return "object"
}

/**
 * Asserts that every row has exactly the expected columns, in order. Use this
 * when a regression could silently drop, duplicate or rename a column.
 *
 * @since 4.0.0
 */
export const assertRowKeys = (
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: ReadonlyArray<string>,
  message?: string
): void => {
  for (const [index, row] of rows.entries()) {
    assert.deepStrictEqual(Object.keys(row), columns, message ?? `row ${index} columns`)
  }
}

/**
 * Asserts the JavaScript representation of the named columns for every row.
 *
 * **Example**
 *
 * ```ts
 * assertColumnTypes(rows, { id: "bigint", tags: "array", meta: "object" })
 * ```
 *
 * @since 4.0.0
 */
export const assertColumnTypes = (
  rows: ReadonlyArray<Record<string, unknown>>,
  expected: Readonly<Record<string, JsValueType>>,
  message?: string
): void => {
  assert.isAtLeast(rows.length, 1, `${message ?? "assertColumnTypes"} needs at least one row`)
  for (const [rowIndex, row] of rows.entries()) {
    for (const [column, type] of Object.entries(expected)) {
      assert.isTrue(column in row, `row ${rowIndex} is missing column ${column}`)
      assert.strictEqual(
        jsTypeOf(row[column]),
        type,
        `${message ?? "assertColumnTypes"}: row ${rowIndex} column ${column}`
      )
    }
  }
}

/**
 * Asserts the full row set. Wraps `assert.deepStrictEqual` so the failure
 * message names the fixture.
 *
 * @since 4.0.0
 */
export const assertRows = (
  actual: ReadonlyArray<unknown>,
  expected: ReadonlyArray<unknown>,
  message = "rows"
): void => {
  assert.deepStrictEqual(actual, expected, message)
}

/**
 * Asserts a compiled `sql` fragment's SQL text and bind parameters.
 *
 * **Example**
 *
 * ```ts
 * assertCompiled(sql`select * from t where id = ${1}`, ["select * from t where id = ?", [1]])
 * ```
 *
 * @since 4.0.0
 */
export const assertCompiled = (
  statement: SqlStatement<unknown>,
  expected: readonly [sql: string, params: ReadonlyArray<unknown>],
  message?: string
): void => {
  assert.deepStrictEqual(statement.compile(), expected, message ?? "compiled statement")
}

/**
 * Expected shape of a classified `SqlError`.
 *
 * @since 4.0.0
 */
export interface ExpectedSqlError {
  /** `reason._tag` of the `SqlError`, such as `SqlSyntaxError`. */
  readonly reason: string
  /** `SqlError.isRetryable`, which delegates to the reason. */
  readonly retryable: boolean
  /** Optional substring that the raw message must contain. */
  readonly messageIncludes?: string
}

/**
 * Asserts that a failure is a `SqlError` with the expected reason and retry
 * semantics. Kept structural so classification can change without rewriting
 * every call site.
 *
 * @since 4.0.0
 */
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

/**
 * Returns the message of the original driver error carried in a `SqlError`'s
 * reason. DuckDB's category prefix only exists on that cause.
 *
 * @since 4.0.0
 */
export const sqlErrorCauseMessage = (error: SqlError): string => {
  const cause = (error.reason as { readonly cause?: unknown }).cause
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * Returns the DuckDB category recorded on the classified cause, if any.
 *
 * **Details**
 *
 * The parser and the tagged cause are internal, so assertions read the
 * category structurally instead of importing a type the package does not
 * publish.
 *
 * @since 4.0.0
 */
export const sqlErrorCauseCategory = (error: Pick<SqlError, "reason">): string | undefined => {
  const cause = (error.reason as { readonly cause?: unknown }).cause
  if (typeof cause !== "object" || cause === null || !("category" in cause)) {
    return undefined
  }
  const category = (cause as { readonly category?: unknown }).category
  return typeof category === "string" ? category : undefined
}

/**
 * Collects a stream into a plain array.
 *
 * @since 4.0.0
 */
export const collectRows = <A, E, R>(
  stream: Stream.Stream<A, E, R>
): Effect.Effect<ReadonlyArray<A>, E, R> => Stream.runCollect(stream)

/**
 * Asserts that consuming a stream yields exactly the expected rows and that
 * the stream ends on its own (no truncated result).
 *
 * @since 4.0.0
 */
export const assertStreamRows = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
  expected: ReadonlyArray<A>,
  message = "stream rows"
): Effect.Effect<void, E, R> =>
  Effect.map(collectRows(stream), (rows) => {
    assert.deepStrictEqual(rows, expected, message)
  })

/*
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

/*
 * Fault injection: SQL that makes DuckDB raise a real error of a known
 * category.
 *
 * **Details**
 *
 * DuckDB 2.0.1 errors are plain `Error` objects: `errorType`, `code` and
 * `errno` are `undefined` and `Object.keys(error)` is empty, so the only
 * reliable signal is the `<Category> Error:` prefix in `message`. Rather than
 * inventing fake messages, every fault below runs against a real database and
 * fails for the reason the category names.
 *
 * {@link faults} covers the categories that can be triggered deterministically
 * in-process. Two categories are deliberately not in the default set:
 *
 * - `Out of Memory Error` needs a memory-limited instance plus a query large
 *   enough to exceed it, which is slow and machine-dependent.
 * - `Not Implemented Error` and `Internal Error` have no stable, portable
 *   trigger on 2.0.1.
 * - `Permission Error` is reported as `Invalid Input Error` by 2.0.1 when
 *   writing to a read-only database, so it belongs to a separate assertion
 *   rather than a distinct category.
 *
 * `HTTP Error` requires network access and is exported separately as
 * {@link networkFault}. Tests that use it must be opt-in.
 *
 * The error classification task (TRAJS-8) should extend this module, not
 * scatter trigger SQL through its tests.
 *
 * @since 4.0.0
 */
/**
 * Paths a fault may reference. Supplied by the fixture so no test hard-codes a
 * temporary directory.
 *
 * @since 4.0.0
 */
export interface FaultContext {
  readonly directory: string
  readonly filename: string
}

/**
 * A SQL-triggered fault: a sequence of statements whose last statement is
 * expected to fail with {@link category}.
 *
 * @since 4.0.0
 */
export interface SqlFault {
  readonly name: string
  /** DuckDB message prefix, without the trailing ` Error:`. */
  readonly category: string
  readonly statements: (context: FaultContext) => ReadonlyArray<string>
  /** True when the fault needs network access and must not be in the default gate. */
  readonly network?: boolean
}

const fixed = (category: string, sql: string): SqlFault => ({
  name: category.toLowerCase().replaceAll(" ", "-"),
  category,
  statements: () => [sql]
})

/**
 * A query heavy enough that interrupting it is observable, but cheap to start.
 *
 * @since 4.0.0
 */
export const EXPENSIVE_SQL = "select count(*) from range(10000000000) a, range(1000) b"

/**
 * Real, deterministic DuckDB errors keyed by the behavior they exercise.
 *
 * @since 4.0.0
 */
export const faults = {
  parser: fixed("Parser", "SELEC 1"),
  binder: fixed("Binder", "select missing_column from range(1)"),
  catalog: fixed("Catalog", "select * from missing_table"),
  unique: {
    name: "unique-violation",
    category: "Constraint",
    statements: () => [
      "create table unique_fault (id integer primary key)",
      "insert into unique_fault values (1)",
      "insert into unique_fault values (1)"
    ]
  },
  notNull: {
    name: "not-null-violation",
    category: "Constraint",
    statements: () => [
      "create table not_null_fault (id integer not null)",
      "insert into not_null_fault values (null)"
    ]
  },
  conversion: fixed("Conversion", "select 'abc'::integer"),
  invalidInput: fixed("Invalid Input", "select error('injected fault')"),
  transactionContext: fixed("TransactionContext", "rollback"),
  nestedTransaction: {
    name: "nested-transaction",
    category: "TransactionContext",
    statements: () => ["begin", "begin"]
  },
  resourceInUse: {
    name: "resource-in-use",
    category: "Resource In Use",
    statements: (context) => [
      `attach '${context.filename}' as first_attach`,
      `attach '${context.filename}' as second_attach`
    ]
  },
  savepoint: {
    name: "savepoint",
    category: "Parser",
    statements: () => ["savepoint sp1"]
  },
  io: {
    name: "io",
    category: "IO",
    statements: (context) => [`copy (select 1) to '${join(context.directory, "missing", "out.csv")}'`]
  }
} as const satisfies Record<string, SqlFault>

/**
 * `HTTP Error` trigger. Requires network access because DuckDB downloads the
 * extension, so it is excluded from {@link faults} and from the default gate.
 *
 * @since 4.0.0
 */
export const networkFault: SqlFault = {
  ...fixed("HTTP", "install nonexistent_effect_test_extension"),
  name: "http",
  network: true
}

/**
 * Runs a fault's statements in order. The effect succeeds only if the fault
 * did not trigger, which a test should treat as a broken fixture.
 *
 * @since 4.0.0
 */
export const runFault = (
  client: Pick<SqlClient.SqlClient, "unsafe">,
  fault: SqlFault,
  context: FaultContext
): Effect.Effect<void, SqlError> =>
  Effect.forEach(
    fault.statements(context),
    (statement) => client.unsafe(statement).pipe(Effect.asVoid),
    { discard: true }
  )

/**
 * Runs a fault and returns the `SqlError` it produced.
 *
 * @since 4.0.0
 */
export const captureFault = (
  client: Pick<SqlClient.SqlClient, "unsafe">,
  fault: SqlFault,
  context: FaultContext
): Effect.Effect<SqlError, void> => Effect.flip(runFault(client, fault, context))

/**
 * Statement used by the open-result fault: more rows than one streaming chunk,
 * so the reader holds the connection while rows remain unread.
 *
 * @since 4.0.0
 */
export const STREAM_SQL = "select * from range(100000) r(i)"

/**
 * Captures the rejection of a raw driver call. The effect dies when the call
 * unexpectedly succeeds, because every caller uses it to prove a failure
 * exists.
 *
 * @since 4.0.0
 */
export const captureRawRejection = (run: () => Promise<unknown>): Effect.Effect<unknown> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => cause
  }).pipe(
    Effect.matchEffect({
      onFailure: Effect.succeed,
      onSuccess: () => Effect.die("expected the DuckDB statement to fail")
    })
  )

/**
 * Fails a statement after an earlier error aborted the explicit transaction.
 * The intermediate catalog failure is the trigger, so it is ignored on
 * purpose; the statement under test is the one after it.
 *
 * @since 4.0.0
 */
export const captureAbortedTransaction = (
  client: Pick<SqlClient.SqlClient, "unsafe">
): Effect.Effect<SqlError, SqlError> =>
  Effect.gen(function*() {
    yield* client.unsafe("begin")
    yield* client.unsafe("select * from missing_after_begin").pipe(Effect.ignore)
    return yield* client.unsafe("select 1").pipe(
      Effect.matchEffect({
        onFailure: (error) => Effect.succeed(error),
        onSuccess: () => Effect.die("expected the aborted transaction to reject the statement")
      })
    )
  })

/**
 * Leaves a streaming result undrained and captures the failure of the next
 * statement on the same connection.
 *
 * @since 4.0.0
 */
export const captureOpenResultError = (
  connection: Duckdb.DuckDBConnection
): Effect.Effect<unknown> =>
  Effect.gen(function*() {
    const reader = yield* Effect.promise(() => connection.streamAndReadUntil(STREAM_SQL, 2048))
    return yield* Effect.ensuring(
      captureRawRejection(() => connection.run("select 1")),
      Effect.sync(() => reader.closeSync())
    )
  })

/**
 * Starts a transaction on `transaction`, makes a competing connection modify
 * the same row, and captures the write conflict. Both transactions are rolled
 * back before returning.
 *
 * @since 4.0.0
 */
export const captureWriteConflict = (
  transaction: Pick<SqlClient.SqlClient, "unsafe">,
  competing: Duckdb.DuckDBConnection
): Effect.Effect<unknown, SqlError> =>
  Effect.gen(function*() {
    yield* transaction.unsafe("begin")
    yield* transaction.unsafe("update write_conflict_fault set value = 1 where id = 1")
    yield* Effect.promise(() => competing.run("begin"))
    const error = yield* captureRawRejection(() =>
      competing.run("update write_conflict_fault set value = 2 where id = 1")
    )
    yield* Effect.promise(() => competing.run("rollback"))
    yield* transaction.unsafe("rollback").pipe(Effect.ignore)
    return error
  })

/**
 * Starts {@link EXPENSIVE_SQL} on a raw connection, interrupts it, and returns
 * the rejection DuckDB produced.
 *
 * **When to use**
 *
 * Use only in `it.live`: the query runs on a real worker thread and the fixture
 * must wait real time before interrupting it. This is the documented exception
 * to "no sleep in tests" — the sleep creates the race the test needs, it does
 * not stand in for waiting on a scheduled effect.
 *
 * @since 4.0.0
 */
export const interruptQuery = (
  connection: Duckdb.DuckDBConnection,
  sql = EXPENSIVE_SQL,
  delay: Duration.Input = "50 millis"
): Effect.Effect<unknown> =>
  Effect.gen(function*() {
    let captured: unknown
    const running = connection.run(sql).then(
      () => undefined,
      (cause) => {
        captured = cause
      }
    )
    yield* Effect.sleep(delay)
    connection.interrupt()
    yield* Effect.promise(() => running)
    return captured
  })

/*
 * Fixture for the DuckDB Quack server used by the remote-access suite.
 *
 * **Details**
 *
 * Quack is a DuckDB extension: a process that runs
 * `SELECT * FROM quack_serve(...)` starts an HTTP server, and another process
 * attaches it with `ATTACH 'quack:host:port'`. Both sides run the same engine,
 * so the fixture can host the server in the test process without a system
 * DuckDB installation. The extension itself is downloaded on first use
 * (`INSTALL quack`, about 46 MB); a machine without network access fails with a
 * message that says so instead of skipping.
 *
 * Tests never guess a free port: {@link freePort} asks the operating system for
 * one, and the server is started on loopback only.
 *
 * @since 4.0.0
 */
/**
 * A running Quack server plus the connection that hosts it.
 *
 * @since 4.0.0
 */
export interface QuackServer {
  /** RPC URI to hand to `ATTACH`, such as `quack:127.0.0.1:54321`. */
  readonly uri: string
  /** Shared token the client must present. */
  readonly token: string
  readonly port: number
  /** TLS material when the server runs over HTTPS; `undefined` when plain. */
  readonly tls: QuackTls | undefined
  readonly exec: (sql: string) => Effect.Effect<void, SqlError>
  readonly query: (sql: string) => Effect.Effect<ReadonlyArray<Record<string, unknown>>, SqlError>
  /** Stops accepting new connections; already attached clients may keep working. */
  readonly stop: Effect.Effect<void, SqlError>
  /** Stops and starts the server again on the same port. */
  readonly restart: Effect.Effect<void, SqlError>
}

/**
 * Options for {@link quackServer}.
 *
 * @since 4.0.0
 */
export interface QuackServerOptions {
  /** Token shared with the client; defaults to a fixed 12-character value. */
  readonly token?: string | undefined
  /** Statements executed before the server starts, such as table setup. */
  readonly setup?: ReadonlyArray<string> | undefined
  /** Serve over HTTPS instead of plaintext HTTP. */
  readonly tls?: QuackTlsOptions | undefined
}

/**
 * Where the fixture's TLS certificate and key live, plus the SHA-256
 * fingerprint a client pins with `ssl_fingerprint`.
 *
 * @since 4.0.0
 */
export interface QuackTls {
  readonly certFile: string
  readonly keyFile: string
  readonly fingerprint: string
}

/**
 * Options for an HTTPS Quack server.
 *
 * **Details**
 *
 * Without `certFile`/`keyFile`, the fixture calls
 * `quack_generate_keys(directory := ...)`, which writes `server.pem` and
 * `private_key.pem` and reports the fingerprint. The generated certificate has
 * `CN=localhost` and no subject alternative name, which is enough because the
 * client pins the fingerprint; see `docs/REMOTE.md` for what that means for hostname
 * verification.
 *
 * @since 4.0.0
 */
export interface QuackTlsOptions {
  /** Directory that receives generated key material. */
  readonly directory: string
  /** Existing PEM certificate; generated when omitted with `keyFile`. */
  readonly certFile?: string | undefined
  /** Existing PEM private key; generated when omitted with `certFile`. */
  readonly keyFile?: string | undefined
  /** Passed to `quack_serve`; allows requests whose Host header differs. */
  readonly allowOtherHostname?: boolean | undefined
}

const DEFAULT_TOKEN = "quack-test-token"

const sqlError = (message: string, cause: unknown): SqlError =>
  new SqlError({
    reason: classifyError(cause, message, "execute")
  })

const run = (
  connection: Duckdb.DuckDBConnection,
  sql: string
): Effect.Effect<Duckdb.DuckDBResultReader, SqlError> =>
  Effect.tryPromise({
    try: () => connection.runAndReadAll(sql),
    catch: (cause) => sqlError("Quack fixture: Failed to execute statement", cause)
  })

/**
 * Resolves to a port the operating system reports as free on loopback.
 *
 * @since 4.0.0
 */
export const freePort: Effect.Effect<number> = Effect.promise(() =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Quack fixture: could not read the allocated port")))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
)

/**
 * Makes sure the `quack` extension is installed and loaded.
 *
 * **Details**
 *
 * `INSTALL quack` needs network access the first time on a machine. The failure
 * is reported as a `ConnectionError` that names the requirement, because a
 * skipped remote test would hide the very behavior this suite exists to prove.
 *
 * @since 4.0.0
 */
export const ensureQuack = (
  connection: Duckdb.DuckDBConnection
): Effect.Effect<void, SqlError> =>
  Effect.gen(function*() {
    const reader = yield* run(
      connection,
      "select installed from duckdb_extensions() where extension_name = 'quack'"
    )
    const installed = reader.getRowObjectsJS()[0]?.["installed"] === true
    if (!installed) {
      yield* run(connection, "INSTALL quack").pipe(
        Effect.mapError((error) =>
          new SqlError({
            reason: new ConnectionError({
              message: `Quack fixture: the quack extension is not installed and could not be downloaded. ` +
                `The remote suite needs one successful \`INSTALL quack\` with network access. Cause: ${error.message}`,
              operation: "connect",
              cause: error
            })
          })
        )
      )
    }
    yield* run(connection, "LOAD quack")
  })

const stringLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`

const serveStatement = (
  uri: string,
  token: string,
  tls: QuackTlsOptions | undefined,
  generated: { readonly certFile: string; readonly keyFile: string } | undefined
): string => {
  if (tls === undefined) {
    return `SELECT * FROM quack_serve(listen_uri := ${stringLiteral(uri)}, disable_ssl := true, token := ${
      stringLiteral(token)
    })`
  }
  const certFile = tls.certFile ?? generated!.certFile
  const keyFile = tls.keyFile ?? generated!.keyFile
  return `SELECT * FROM quack_serve(listen_uri := ${stringLiteral(uri)}, disable_ssl := false, ssl_cert_file := ${
    stringLiteral(certFile)
  }, ssl_key_file := ${stringLiteral(keyFile)}, allow_other_hostname := ${
    tls.allowOtherHostname === true ? "true" : "false"
  }, token := ${stringLiteral(token)})`
}

const generateKeys = (
  connection: Duckdb.DuckDBConnection,
  directory: string
): Effect.Effect<{ readonly certFile: string; readonly keyFile: string }, SqlError> =>
  Effect.flatMap(
    run(connection, `SELECT * FROM quack_generate_keys(directory := ${stringLiteral(directory)})`),
    (reader) => {
      const row = reader.getRowObjectsJS()[0]
      const certFile = row?.["cert_file"]
      const keyFile = row?.["key_file"]
      if (typeof certFile !== "string" || typeof keyFile !== "string") {
        return Effect.fail(
          sqlError("Quack fixture: quack_generate_keys did not return a certificate and key", undefined)
        )
      }
      return Effect.succeed({ certFile, keyFile })
    }
  )

const fingerprintOf = (
  connection: Duckdb.DuckDBConnection,
  uri: string
): Effect.Effect<string, SqlError> =>
  Effect.flatMap(
    run(connection, `SELECT info FROM quack_server_list() WHERE listen_uri = ${stringLiteral(uri)}`),
    (reader) => {
      const info = reader.getRowObjectsJS()[0]?.["info"]
      const fingerprint = Array.isArray(info)
        ? (info as ReadonlyArray<{ readonly key?: unknown; readonly value?: unknown }>).find((entry) =>
          entry.key === "ssl_fingerprint"
        )?.value
        : undefined
      return typeof fingerprint === "string"
        ? Effect.succeed(fingerprint)
        : Effect.fail(sqlError("Quack fixture: the HTTPS server did not report an ssl_fingerprint", undefined))
    }
  )

/**
 * Starts a Quack server in the current process and stops it when the scope
 * ends. Setup statements run before the server starts listening.
 *
 * @since 4.0.0
 */
export const quackServer = (
  options: QuackServerOptions = {}
): Effect.Effect<QuackServer, SqlError, Scope.Scope> =>
  Effect.gen(function*() {
    const connection = yield* rawConnection()
    yield* ensureQuack(connection)
    const token = options.token ?? DEFAULT_TOKEN
    const port = yield* freePort
    const uri = `quack:127.0.0.1:${port}`

    const exec: QuackServer["exec"] = (sql) => Effect.asVoid(run(connection, sql))
    const query: QuackServer["query"] = (sql) => Effect.map(run(connection, sql), (reader) => reader.getRowObjectsJS())

    yield* Effect.forEach(options.setup ?? [], exec, { discard: true })
    const generated =
      options.tls !== undefined && (options.tls.certFile === undefined || options.tls.keyFile === undefined)
        ? yield* generateKeys(connection, options.tls.directory)
        : undefined
    const serve = exec(serveStatement(uri, token, options.tls, generated))
    yield* serve

    const tls = options.tls === undefined
      ? undefined
      : {
        certFile: options.tls.certFile ?? generated!.certFile,
        keyFile: options.tls.keyFile ?? generated!.keyFile,
        fingerprint: yield* fingerprintOf(connection, uri)
      }

    const stop = exec(`CALL quack_stop('${uri}')`).pipe(Effect.ignore)
    yield* Effect.addFinalizer(() => stop)
    return {
      uri,
      token,
      port,
      tls,
      exec,
      query,
      stop,
      restart: Effect.andThen(stop, serve)
    } satisfies QuackServer
  })

/**
 * Runs `f` with a fresh raw instance, used where a test needs more than one
 * connection on the same instance (for example to prove `CONNECT` is
 * connection-scoped).
 *
 * @since 4.0.0
 */
export const rawInstance = (): Effect.Effect<Duckdb.DuckDBInstance, SqlError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => Duckdb.DuckDBInstance.create(":memory:"),
      catch: (cause) => sqlError("Quack fixture: Failed to open the database", cause)
    }),
    (instance) => Effect.sync(() => instance.closeSync())
  )

/**
 * Opens a raw connection on an instance and disconnects it when the scope ends.
 *
 * @since 4.0.0
 */
export const rawConnectionOn = (
  instance: Duckdb.DuckDBInstance
): Effect.Effect<Duckdb.DuckDBConnection, SqlError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => instance.connect(),
      catch: (cause) => sqlError("Quack fixture: Failed to open a connection", cause)
    }),
    (connection) => Effect.sync(() => connection.disconnectSync())
  )

/**
 * Queries through a raw `@duckdb/node-api` connection, returning JS rows.
 *
 * @since 4.0.0
 */
export const rawQuery = (
  connection: Duckdb.DuckDBConnection,
  sql: string
): Effect.Effect<ReadonlyArray<Record<string, unknown>>, SqlError> =>
  Effect.map(run(connection, sql), (reader) => reader.getRowObjectsJS())

/**
 * Executes a statement through a raw connection.
 *
 * @since 4.0.0
 */
export const rawExec = (
  connection: Duckdb.DuckDBConnection,
  sql: string
): Effect.Effect<void, SqlError> => Effect.asVoid(run(connection, sql))

/*
 * SQL text utilities used by assertions and error fixtures.
 *
 * **Details**
 *
 * The implementation lives in `src/internal/errorMessage.ts` because error
 * classification needs the same redaction before a message reaches a log line.
 * This module only re-exports it, so fixtures and tests cannot drift from the
 * behavior the driver ships.
 *
 * @since 4.0.0
 */
export { REDACTED_LITERAL, sanitizeSql } from "../src/internal/errorMessage.ts"

/*
 * DuckDB versions the test suite is pinned to.
 *
 * **Details**
 *
 * `package.json` pins `@duckdb/node-api` to the exact version below, and
 * `Versions.test.ts` asserts that the native library reports the same DuckDB
 * engine version at runtime. Update the pins together with the lockfile; a
 * version drift is a deliberate decision, not an incidental update.
 *
 * `2.0.1-r.1` is the Node.js Neo client revision that bundles DuckDB `2.0.1`.
 *
 * @since 4.0.0
 */
export const DUCKDB_VERSION = "2.0.1" as const

/**
 * Exact `@duckdb/node-api` version pinned in `package.json`.
 *
 * @since 4.0.0
 */
export const NODE_API_VERSION = "2.0.1-r.1" as const

/**
 * The engine version as reported by `@duckdb/node-api`'s `version()` helper,
 * including its `v` prefix.
 *
 * @since 4.0.0
 */
export const DUCKDB_VERSION_STRING = `v${DUCKDB_VERSION}` as const
