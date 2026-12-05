/**
 * Unit contract for `DuckdbError`: message parsing, category mapping, retry
 * semantics and the redaction of SQL before it reaches a log line.
 *
 * **Details**
 *
 * These cases do not open a database. Integration cases in
 * `test/integration/ErrorClassification.test.ts` prove the same mapping against
 * errors DuckDB really raises; the messages here cover categories that 2.0.1
 * cannot trigger portably (Permission, Not Implemented, Internal, Out of
 * Memory, HTTP) and pin the parser against the documented format.
 *
 * @since 4.0.0
 */
import { DuckdbError } from "@effect/sql-duckdb"
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SqlErrorReason } from "effect/sql/SqlError"

interface ClassifiedCase {
  readonly category: string
  readonly message: string
  readonly reason: string
  readonly retryable: boolean
}

const classify = (message: string): SqlErrorReason =>
  DuckdbError.classifyError(new Error(message), "DuckdbClient: Failed to execute statement", "execute")

const causeOf = (reason: SqlErrorReason): DuckdbError.DuckdbError => reason.cause as DuckdbError.DuckdbError

const cases: ReadonlyArray<ClassifiedCase> = [
  {
    category: "Parser",
    message: `Parser Error: syntax error at or near "SELEC"\n\nLINE 1: SELEC 1\n        ^^^^^`,
    reason: "SqlSyntaxError",
    retryable: false
  },
  {
    category: "Binder",
    message: `Binder Error: Referenced column "missing_column" not found in FROM clause!`,
    reason: "SqlSyntaxError",
    retryable: false
  },
  {
    category: "Catalog",
    message: `Catalog Error: Table with name missing_table does not exist!`,
    reason: "SqlSyntaxError",
    retryable: false
  },
  {
    category: "Constraint",
    message: `Constraint Error: Duplicate key "id: 1" violates primary key constraint.`,
    reason: "UniqueViolation",
    retryable: false
  },
  {
    category: "Constraint",
    message: "Constraint Error: NOT NULL constraint failed: unique_fault.id",
    reason: "ConstraintError",
    retryable: false
  },
  {
    category: "Conversion",
    message: `Conversion Error: Could not convert string 'abc' to INT32`,
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "Invalid Input",
    message: "Invalid Input Error: Authentication failed",
    reason: "AuthenticationError",
    retryable: false
  },
  {
    category: "Invalid Input",
    message: "Invalid Input Error: Could not find a Quack authentication token",
    reason: "AuthenticationError",
    retryable: false
  },
  {
    category: "Invalid Input",
    message: "Invalid Input Error: injected fault",
    reason: "UnknownError",
    retryable: false
  },
  {
    // DuckDB 2.0.1 reports a write on a read-only database as Invalid Input,
    // not as Permission, so permission semantics have to be read from the
    // detail instead of inventing a category the engine never emits.
    category: "Invalid Input",
    message:
      `Invalid Input Error: Cannot execute statement of type "INSERT" on database "ro" which is attached in read-only mode!`,
    reason: "AuthorizationError",
    retryable: false
  },
  {
    category: "TransactionContext",
    message: "TransactionContext Error: Current transaction is aborted (please ROLLBACK)",
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "TransactionContext",
    message: "TransactionContext Error: cannot start a transaction within a transaction",
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "TransactionContext",
    message: "TransactionContext Error: Conflict on update!",
    reason: "SerializationError",
    retryable: true
  },
  {
    category: "TransactionContext",
    message: "TransactionContext Error: Failed to commit: Conflicting transaction",
    reason: "SerializationError",
    retryable: true
  },
  {
    category: "TransactionContext",
    message:
      `TransactionContext Error: Failed to commit: PRIMARY KEY or UNIQUE constraint violation: duplicate key "1"`,
    reason: "UniqueViolation",
    retryable: false
  },
  {
    category: "INTERRUPT",
    message: "INTERRUPT Error: Interrupted!",
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "Resource In Use",
    message:
      "Resource In Use Error: Unique file handle conflict: Cannot attach \"second_attach\" - the database file is already attached",
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "IO",
    message: `IO Error: No files found that match the pattern "out.csv"`,
    reason: "ConnectionError",
    retryable: true
  },
  {
    category: "IO",
    message: `IO Error: Could not set lock on file "test.duckdb": Conflicting lock is held in another process`,
    reason: "LockTimeoutError",
    retryable: true
  },
  {
    category: "HTTP",
    message: "HTTP Error: Failed to download extension",
    reason: "ConnectionError",
    retryable: true
  },
  {
    category: "Out of Memory",
    message: "Out of Memory Error: failed to allocate data of size 1.0 GiB",
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "Permission",
    message: "Permission Error: Cannot access file",
    reason: "AuthorizationError",
    retryable: false
  },
  {
    category: "Not Implemented",
    message: "Not Implemented Error: feature not supported",
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "Internal",
    message: "Internal Error: unexpected failure in the optimizer",
    reason: "UnknownError",
    retryable: false
  }
]

describe("DuckdbError.classifyError", () => {
  it.effect("maps every documented DuckDB category to a reason and retry policy", () =>
    Effect.sync(() => {
      for (const testCase of cases) {
        const reason = classify(testCase.message)
        const cause = causeOf(reason)
        assert.strictEqual(reason._tag, testCase.reason, `${testCase.category} reason`)
        assert.strictEqual(reason.isRetryable, testCase.retryable, `${testCase.category} retryability`)
        assert.strictEqual(cause.category, testCase.category, `${testCase.category} category`)
        assert.include(cause.rawMessage, testCase.message, `${testCase.category} raw message`)
        if (testCase.reason === "UniqueViolation") {
          assert.strictEqual(
            (reason as { readonly constraint: string }).constraint,
            "unknown",
            `${testCase.category} constraint`
          )
        }
      }
    }))

  it.effect("keeps an unknown category and its raw message instead of dropping it", () =>
    Effect.sync(() => {
      const message = "Frobnicator Error: the engine invented a new failure"
      const reason = classify(message)
      const cause = causeOf(reason)
      assert.strictEqual(reason._tag, "UnknownError")
      assert.isFalse(reason.isRetryable)
      assert.strictEqual(cause.category, "Frobnicator")
      assert.strictEqual(cause.rawMessage, message)
      assert.include(String(reason.message), "Frobnicator")
    }))

  it.effect("does not share mutable state between classifications", () =>
    Effect.sync(() => {
      const first = causeOf(classify("Parser Error: first"))
      const second = causeOf(classify("Catalog Error: second"))
      assert.strictEqual(first.category, "Parser")
      assert.strictEqual(second.category, "Catalog")
    }))
})

describe("DuckdbError tagged error", () => {
  it.effect("keeps the raw message and original cause as a tagged error", () =>
    Effect.sync(() => {
      const original = new Error(`Parser Error: syntax error at or near "SELEC"`)
      const reason = DuckdbError.classifyError(original, "DuckdbClient: Failed to execute statement", "execute")
      const cause = causeOf(reason)
      assert.instanceOf(cause, DuckdbError.DuckdbError)
      assert.strictEqual(cause._tag, "DuckdbError")
      assert.strictEqual(cause.name, "DuckdbError")
      assert.strictEqual(cause.message, original.message)
      assert.strictEqual(cause.rawMessage, original.message)
      assert.strictEqual(cause.original, original)
      assert.strictEqual(String(cause), `DuckdbError: ${original.message}`)
    }))
})

describe("DuckdbError.parseMessage", () => {
  it.effect("extracts categories that contain spaces", () =>
    Effect.sync(() => {
      for (const category of ["Invalid Input", "Resource In Use", "Out of Memory", "Not Implemented"]) {
        const parsed = DuckdbError.parseMessage(`${category} Error: detail`)
        assert.strictEqual(parsed.category, category)
        assert.strictEqual(parsed.detail, "detail")
      }
    }))

  it.effect("keeps the LINE position, SQL fragment and caret", () =>
    Effect.sync(() => {
      const parsed = DuckdbError.parseMessage(
        `Parser Error: syntax error at or near "SELEC"\n\nLINE 1: SELEC 1\n        ^^^^^`
      )
      assert.strictEqual(parsed.category, "Parser")
      assert.strictEqual(parsed.detail, `syntax error at or near "SELEC"`)
      assert.deepStrictEqual(parsed.location, { line: 1, sql: "SELEC 1", caret: "^^^^^" })
    }))

  it.effect("finds the category after driver context such as failed statement extraction", () =>
    Effect.sync(() => {
      const parsed = DuckdbError.parseMessage(
        `Failed to extract statements: Parser Error: syntax error at or near "SELEC"\n\nLINE 1: SELEC 1\n        ^^^^^`
      )
      assert.strictEqual(parsed.category, "Parser")
      assert.strictEqual(parsed.detail, `syntax error at or near "SELEC"`)
    }))

  it.effect("keeps the whole message when there is no category prefix", () =>
    Effect.sync(() => {
      const message = "something went wrong without a DuckDB prefix"
      const parsed = DuckdbError.parseMessage(message)
      assert.strictEqual(parsed.category, "Unknown")
      assert.strictEqual(parsed.detail, message)
      assert.strictEqual(parsed.rawMessage, message)
      assert.isUndefined(parsed.location)
    }))
})

describe("DuckdbError log safety", () => {
  it.effect("redacts SQL literals and truncates the logged message, keeping the cause intact", () =>
    Effect.sync(() => {
      const raw =
        `Conversion Error: Could not convert string 'hunter2' to INT32\n\nLINE 1: select 'hunter2'::integer\n                    ^^^^^^^^^`
      const reason = classify(raw)
      const logged = String(reason.message)
      assert.notInclude(logged, "hunter2")
      assert.include(logged, "Conversion Error")
      assert.include(causeOf(reason).rawMessage, "hunter2")
    }))

  it.effect("bounds the logged message length", () =>
    Effect.sync(() => {
      const reason = classify(`Invalid Input Error: ${"x".repeat(2_000)}`)
      assert.isAtMost(String(reason.message).length, 300)
      assert.include(causeOf(reason).rawMessage, "x".repeat(2_000))
    }))

  it.effect("sanitizeSql masks doubled quotes and truncates", () =>
    Effect.sync(() => {
      assert.strictEqual(
        DuckdbError.sanitizeSql("select 'a''b', 'c' from t"),
        `select ${DuckdbError.REDACTED_LITERAL}, ${DuckdbError.REDACTED_LITERAL} from t`
      )
      assert.strictEqual(DuckdbError.sanitizeSql("select 1 from t where x = 1", 10), "select 1 f...")
    }))
})
