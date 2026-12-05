/**
 * Integration contract for DuckDB error classification.
 *
 * **Details**
 *
 * Every category that DuckDB 2.0.1 can raise deterministically is triggered by
 * a real statement here, then classified through the same code path the client
 * uses. Categories that cannot be produced portably (Permission, Not
 * Implemented, Internal, Out of Memory, HTTP) are covered by the unit contract
 * in `test/unit/ErrorClassification.test.ts`; the read-only case proves the
 * permission behavior the engine does emit.
 *
 * @since 4.0.0
 */
import { DuckdbError } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import {
  assertSqlError,
  captureAbortedTransaction,
  captureFault,
  captureOpenResultError,
  captureRawRejection,
  captureWriteConflict,
  faults,
  interruptQuery,
  rawConnection,
  sqlErrorCauseMessage,
  tempDatabase,
  withClient,
  withFileClient,
  withRawConnection
} from "../utils/index.ts"
import type { ExpectedSqlError } from "../utils/index.ts"

const expectations = {
  parser: { reason: "SqlSyntaxError", retryable: false },
  binder: { reason: "SqlSyntaxError", retryable: false },
  catalog: { reason: "SqlSyntaxError", retryable: false },
  unique: { reason: "UniqueViolation", retryable: false },
  notNull: { reason: "ConstraintError", retryable: false },
  conversion: { reason: "UnknownError", retryable: false },
  invalidInput: { reason: "UnknownError", retryable: false },
  transactionContext: { reason: "UnknownError", retryable: false },
  nestedTransaction: { reason: "UnknownError", retryable: false },
  savepoint: { reason: "SqlSyntaxError", retryable: false },
  resourceInUse: { reason: "UnknownError", retryable: false },
  io: { reason: "ConnectionError", retryable: true }
} as const satisfies Record<keyof typeof faults, ExpectedSqlError>

const classify = (cause: unknown): SqlError["reason"] =>
  DuckdbError.classifyError(cause, "DuckdbClient: Failed to execute statement", "execute")

const causeOf = (error: SqlError): DuckdbError.DuckdbError => error.reason.cause as DuckdbError.DuckdbError

describe("real DuckDB categories", () => {
  for (const [key, fault] of Object.entries(faults)) {
    it.effect(`${fault.category}: ${fault.name}`, () =>
      withFileClient((client, database) =>
        Effect.gen(function*() {
          const error = yield* captureFault(client, fault, database)
          assertSqlError(error, expectations[key as keyof typeof expectations])
          assert.strictEqual(causeOf(error).category, fault.category)
          assert.include(sqlErrorCauseMessage(error), `${fault.category} Error:`)
          if (key === "unique") {
            assert.strictEqual((error.reason as { readonly constraint: string }).constraint, "unknown")
          }
        })
      ))
  }

  it.effect("an aborted transaction keeps the rollback instruction", () =>
    withClient((client) =>
      Effect.gen(function*() {
        const error = yield* captureAbortedTransaction(client)
        assertSqlError(error, { reason: "UnknownError", retryable: false })
        assert.strictEqual(causeOf(error).category, "TransactionContext")
        assert.match(String(error.message), /aborted/i)
        assert.match(String(error.message), /rollback/i)
      })
    ))

  it.effect("a write conflict is retryable", () =>
    withFileClient((client) =>
      Effect.gen(function*() {
        yield* client.unsafe("create table write_conflict_fault (id integer primary key, value integer)")
        yield* client.unsafe("insert into write_conflict_fault values (1, 0)")
        const competing = yield* Effect.acquireRelease(
          Effect.promise(() => client.instance.connect()),
          (connection) => Effect.sync(() => connection.disconnectSync())
        )

        const raw = yield* captureWriteConflict(client, competing)
        const reason = classify(raw)
        assert.strictEqual(reason._tag, "SerializationError")
        assert.isTrue(reason.isRetryable)
        assert.strictEqual((reason.cause as DuckdbError.DuckdbError).category, "TransactionContext")
      })
    ))

  it.effect("a write on a read-only database is not retryable", () =>
    Effect.gen(function*() {
      const database = yield* tempDatabase()
      // Close the writer before reopening read-only: DuckDB keeps a write lock
      // for the lifetime of the instance.
      yield* Effect.scoped(
        Effect.gen(function*() {
          const writer = yield* rawConnection(database.filename)
          yield* Effect.promise(() => writer.run("create table read_only_fault (id integer)"))
        })
      )

      const reader = yield* rawConnection(database.filename, { access_mode: "READ_ONLY" })
      const raw = yield* captureRawRejection(() => reader.run("insert into read_only_fault values (1)"))
      const reason = classify(raw)
      assert.strictEqual(reason._tag, "AuthorizationError")
      assert.isFalse(reason.isRetryable)
      assert.include(String(reason.message), "read-only")
    }))

  it.effect("an undrained stream names the offending connection state", () =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        const raw = yield* captureOpenResultError(connection)
        const reason = classify(raw)
        assert.strictEqual(reason._tag, "UnknownError")
        assert.isFalse(reason.isRetryable)
        assert.strictEqual((reason.cause as DuckdbError.DuckdbError).category, "Resource In Use")
        assert.match(String(reason.message), /drain or destroy/i)
      })
    ))

  it.live("an interrupted query is reported as INTERRUPT and is not retryable", () =>
    Effect.gen(function*() {
      const connection = yield* rawConnection()
      const raw = yield* interruptQuery(connection)
      const reason = classify(raw)
      assert.strictEqual(reason._tag, "UnknownError")
      assert.isFalse(reason.isRetryable)
      assert.strictEqual((reason.cause as DuckdbError.DuckdbError).category, "INTERRUPT")
      assert.match(String(reason.message), /interrupt/i)
    }))
})
