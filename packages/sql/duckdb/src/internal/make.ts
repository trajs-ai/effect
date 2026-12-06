/**
 * Construction of the DuckDB `SqlClient`.
 *
 * **Details**
 *
 * Opens the process-wide `DuckDBInstance` lease, builds the connection provider
 * from the configured strategy, validates and runs the `ATTACH` statements,
 * pings the database by default, and assembles the `DuckdbClient` extensions
 * (`insertQuery`, `withAppender`, `instance`, `config`) on top of the generic
 * client. `DuckdbClient.make` adds the service tag to what this module
 * returns.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import type * as Reactivity from "effect/reactivity/Reactivity"
import type * as Scope from "effect/Scope"
import * as Client from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import * as Statement from "effect/sql/Statement"
import type { DuckdbAppender, DuckdbAppenderError } from "../DuckdbAppender.ts"
import type { DuckdbClientConfig } from "../DuckdbClient.ts"
import { insertQuery as compileInsert } from "../DuckdbInsert.ts"
import type { DuckdbInsertOptions } from "../DuckdbInsert.ts"
import { serializedConnections } from "../DuckdbPool.ts"
import { withClientAppender } from "./appender.ts"
import { attachStatement } from "./attach.ts"
import { classifyError } from "./classify.ts"
import { attachCompiler, makeCompiler } from "./compiler.ts"
import { compileAndRun } from "./execute.ts"
import { acquire as acquireInstance, instanceOptions } from "./instance.ts"

const ATTR_DB_SYSTEM_NAME = "db.system.name"
const ATTR_DB_NAMESPACE = "db.namespace"

const DEFAULT_FILENAME = ":memory:"

/**
 * The part of a `DuckdbClient` that construction assembles; `make` adds the
 * service tag.
 *
 * @internal
 * @since 4.0.0
 */
export type DuckdbClientBody = Client.SqlClient & {
  readonly config: DuckdbClientConfig
  readonly instance: Duckdb.DuckDBInstance
  readonly insertQuery: <A extends object = Record<string, unknown>>(
    options: DuckdbInsertOptions
  ) => Effect.Effect<ReadonlyArray<A>, SqlError>
  readonly withAppender: <A, E, R>(
    table: string,
    f: (appender: DuckdbAppender) => Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | DuckdbAppenderError | SqlError, R>
}

/**
 * Builds the client, its instance lease and its connection provider.
 *
 * @internal
 * @since 4.0.0
 */
export const makeClient = (
  options: DuckdbClientConfig
): Effect.Effect<DuckdbClientBody, SqlError, Scope.Scope | Reactivity.Reactivity> =>
  Effect.gen(function*() {
    // Validating the attach configuration is part of construction, so a bad
    // entry fails with a `SqlError` on the effect's error channel instead of
    // becoming a defect inside the layer. `attachStatement` still throws for
    // direct callers.
    const attachments = yield* Effect.forEach(
      options.attach ?? [],
      (config) =>
        Effect.try({
          try: () => ({ alias: config.alias, statement: attachStatement(config) }),
          catch: (cause) =>
            new SqlError({
              reason: new UnknownError({
                message: cause instanceof Error ? cause.message : String(cause),
                operation: "attach",
                cause
              })
            })
        })
    )
    const filename = options.filename ?? DEFAULT_FILENAME
    const instanceConfiguration = instanceOptions(options)
    const compiler = makeCompiler(options.transformQueryNames)
    const spanAttributes = {
      [ATTR_DB_SYSTEM_NAME]: "duckdb",
      [ATTR_DB_NAMESPACE]: filename,
      ...options.spanAttributes
    }
    const transformRows = options.transformResultNames
      ? Statement.defaultTransforms(options.transformResultNames).array
      : undefined

    const instanceLease = yield* Effect.acquireRelease(
      acquireInstance(filename, instanceConfiguration),
      (lease) => Effect.sync(lease.release)
    )
    const instance = instanceLease.instance

    const provider = yield* (options.connectionStrategy ?? serializedConnections)(instance, {
      resultRepresentation: options.resultRepresentation
    })

    if (attachments.length > 0 || options.disableInitialPing !== true) {
      yield* Effect.scoped(
        provider.acquirer.pipe(
          Effect.flatMap((connection) =>
            Effect.gen(function*() {
              for (const attachment of attachments) {
                yield* connection.executeUnprepared(attachment.statement, [], undefined).pipe(
                  Effect.mapError((error) => attachFailure(attachment.alias, error))
                )
              }
              if (options.disableInitialPing !== true) {
                yield* connection.executeUnprepared("select 1", [], undefined)
              }
            })
          )
        )
      )
    }

    const client = yield* Client.make({
      driver: "duckdb",
      acquirer: provider.acquirer,
      borrower: provider.borrower,
      ...(provider.transactionAcquirer === undefined ? {} : { transactionAcquirer: provider.transactionAcquirer }),
      onCommitFailure: provider.onCommitFailure,
      compiler,
      // DuckDB has no `SAVEPOINT`, so a nested transaction joins the one
      // already open in this fiber instead: the body runs on the same
      // connection, commits nothing on its own, and a failure propagates to the
      // outer level, which rolls the whole transaction back.
      transactionNesting: "join",
      spanAttributes: Object.entries(spanAttributes),
      transformRows
    })

    attachCompiler(client, compiler)

    return Object.assign(client, {
      config: options,
      instance,
      insertQuery: <A extends object = Record<string, unknown>>(insertOptions: DuckdbInsertOptions) =>
        compileAndRun<A>(client, "insert", () => compileInsert(insertOptions, compiler)),
      withAppender: <A, E, R>(
        table: string,
        f: (appender: DuckdbAppender) => Effect.Effect<A, E, R>
      ) =>
        withClientAppender({
          client,
          acquirer: provider.acquirer,
          spanAttributes,
          table,
          f
        })
    })
  })

const attachFailure = (alias: string, error: SqlError): SqlError => {
  const cause = (error.reason as { readonly cause?: unknown }).cause
  return new SqlError({
    reason: classifyError(
      cause ?? error,
      `DuckdbClient: Failed to attach database "${alias}"`,
      "connect",
      "unknown"
    )
  })
}
