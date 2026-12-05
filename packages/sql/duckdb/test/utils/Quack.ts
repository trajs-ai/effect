/**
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
import * as Duckdb from "@duckdb/node-api"
import { DuckdbError } from "@effect/sql-duckdb"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { ConnectionError, SqlError } from "effect/sql/SqlError"
import { createServer } from "node:net"
import { rawConnection } from "./Database.ts"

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
    reason: DuckdbError.classifyError(cause, message, "execute")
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
