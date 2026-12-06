/**
 * Error contract: the classifications DuckDB really raises, the retry policy
 * attached to each, and the redaction applied to a message before it reaches a
 * log line.
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import type { TempDatabase, TestClient } from "./utils.ts"
import { assertSqlError, memoryClient, tempDatabase } from "./utils.ts"

interface Fault {
  readonly statements: (database: TempDatabase) => ReadonlyArray<string>
  readonly category: string
  readonly reason: string
  readonly retryable: boolean
  /** The constraint name reported for a unique violation. */
  readonly constraint?: string
  readonly messageIncludes?: string
}

const faults: Record<string, Fault> = {
  parser: {
    statements: () => ["SELEC 1"],
    category: "Parser",
    reason: "SqlSyntaxError",
    retryable: false
  },
  binder: {
    statements: () => ["select missing_column from range(1)"],
    category: "Binder",
    reason: "SqlSyntaxError",
    retryable: false
  },
  catalog: {
    statements: () => ["select * from missing_table"],
    category: "Catalog",
    reason: "SqlSyntaxError",
    retryable: false
  },
  unique: {
    statements:
      () => ["create table u (id integer primary key)", "insert into u values (1)", "insert into u values (1)"],
    category: "Constraint",
    reason: "UniqueViolation",
    retryable: false,
    constraint: "unknown"
  },
  notNull: {
    statements: () => ["create table n (id integer not null)", "insert into n values (null)"],
    category: "Constraint",
    reason: "ConstraintError",
    retryable: false
  },
  conversion: {
    statements: () => ["select 'abc'::integer"],
    category: "Conversion",
    reason: "UnknownError",
    retryable: false
  },
  invalidInput: {
    statements: () => ["select error('injected fault')"],
    category: "Invalid Input",
    reason: "UnknownError",
    retryable: false
  },
  transactionContext: {
    statements: () => ["rollback"],
    category: "TransactionContext",
    reason: "UnknownError",
    retryable: false
  },
  resourceInUse: {
    statements: (
      database
    ) => [`attach '${database.filename}' as first_attach`, `attach '${database.filename}' as second_attach`],
    category: "Resource In Use",
    reason: "UnknownError",
    retryable: false
  },
  io: {
    statements: (database) => [`copy (select 1) to '${database.directory}/missing/out.csv'`],
    category: "IO",
    reason: "ConnectionError",
    retryable: true
  }
}

const failWith = (client: TestClient, statements: ReadonlyArray<string>): Effect.Effect<SqlError> =>
  Effect.forEach(statements, (statement) => client.unsafe(statement), { discard: true }).pipe(
    Effect.matchEffect({
      onFailure: (error) => Effect.succeed(error),
      onSuccess: () => Effect.die("expected the statement to fail")
    })
  )

describe("real engine failures", () => {
  for (const [name, fault] of Object.entries(faults)) {
    it.effect(`classifies a ${name} failure raised by the engine`, () =>
      Effect.gen(function*() {
        const database = yield* tempDatabase()
        const client = yield* memoryClient({ filename: database.filename })
        const error = yield* failWith(client, fault.statements(database))
        assertSqlError(error, { reason: fault.reason, retryable: fault.retryable }, name)
        const cause = error.reason.cause
        assert.instanceOf(cause, Error, name)
        assert.include(cause.message, `${fault.category} Error:`, name)
        assert.include(String(error.message), `${fault.category} Error:`, name)
        if (fault.constraint !== undefined) {
          assert.strictEqual((error.reason as { readonly constraint?: string }).constraint, fault.constraint)
        }
        if (fault.messageIncludes !== undefined) {
          assert.include(String(error.message), fault.messageIncludes, name)
        }
      }))
  }
})

describe("log safety", () => {
  it.effect("redacts a string literal in the message but keeps the driver's own text as the cause", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient()
      const error = yield* failWith(client, ["select 'hunter2'::integer"])
      assertSqlError(error, { reason: "UnknownError", retryable: false })
      assert.include(String(error.message), "Conversion Error")
      assert.notInclude(String(error.message), "hunter2")
      assert.instanceOf(error.reason.cause, Error)
      assert.include((error.reason.cause as Error).message, "hunter2")
    }))

  it.effect("keeps quoted identifiers and numeric literals that are not string literals", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient()
      const identifier = yield* failWith(client, [`select "nope" from range(1)`])
      assert.include(String(identifier.message), `"nope"`)
      const number = yield* failWith(client, ["select cast(999999999999 as integer)"])
      assert.include(String(number.message), "999999999999")
    }))

  it.effect("truncates a long engine message", () =>
    Effect.gen(function*() {
      const client = yield* memoryClient()
      const detail = "x".repeat(2000)
      const error = yield* failWith(client, [`select error('${detail}')`])
      assert.isAtMost(String(error.message).length, 300)
      assert.include((error.reason.cause as Error).message, detail)
    }))
})
