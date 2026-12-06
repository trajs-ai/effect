/**
 * Unit contract for error classification: message parsing, category mapping,
 * retry semantics and the redaction of SQL before it reaches a log line.
 *
 * **Details**
 *
 * These cases do not open a database. Integration cases in
 * `test/ErrorClassification.test.ts` prove the same mapping against
 * errors DuckDB really raises; the messages here cover categories that 2.0.1
 * cannot trigger portably (Permission, Not Implemented, Internal, Out of
 * Memory, HTTP) and pin the parser against the documented format.
 *
 * @since 4.0.0
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SqlErrorReason } from "effect/sql/SqlError"
import { classifyError, DuckdbError } from "../src/internal/classify.ts"
import { parseMessage, REDACTED_LITERAL, sanitizeSql } from "../src/internal/errorMessage.ts"

interface ClassifiedCase {
  readonly category: string
  readonly message: string
  readonly reason: string
  readonly retryable: boolean
  /** Context the client classifies in; `make` opens with `"connection"`. */
  readonly fallback?: "connection" | "unknown"
}

const classify = (message: string, fallback: "connection" | "unknown" = "unknown"): SqlErrorReason =>
  classifyError(new Error(message), "DuckdbClient: Failed to execute statement", "execute", fallback)

const causeOf = (reason: SqlErrorReason): DuckdbError => reason.cause as DuckdbError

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
    // Real message: DuckDB's conflict manager reports an optimistic-concurrency
    // failure on an updated row as exactly `Conflict on update!`.
    category: "TransactionContext",
    message: "TransactionContext Error: Conflict on update!",
    reason: "SerializationError",
    retryable: true
  },
  {
    // Real message: same conflict manager, deleting a row another transaction
    // already updated.
    category: "TransactionContext",
    message: "TransactionContext Error: Conflict on tuple deletion!",
    reason: "SerializationError",
    retryable: true
  },
  {
    // Real shape: the commit path wraps the inner failure with
    // `Failed to commit: %s`, and catalog write-write conflicts are one of the
    // inner messages DuckDB 2.0.1 ships (`Catalog write-write conflict on
    // create with %s`).
    category: "TransactionContext",
    message: `TransactionContext Error: Failed to commit: Catalog write-write conflict on create with "t"`,
    reason: "SerializationError",
    retryable: true
  },
  {
    // Synthetic boundary: the rule used to be `/conflict/i`, so any
    // TransactionContext detail that merely mentioned a conflicting dependency
    // became a retryable SerializationError. Only the conflict-manager messages
    // above describe a transaction that can be retried.
    category: "TransactionContext",
    message: `TransactionContext Error: Failed to commit: conflicting dependency for table "t"`,
    reason: "UnknownError",
    retryable: false
  },
  {
    category: "TransactionContext",
    message:
      `TransactionContext Error: Failed to commit: PRIMARY KEY or UNIQUE constraint violation: duplicate key "1"`,
    reason: "UniqueViolation",
    retryable: false
  },
  {
    // Real message: a second `DuckDBInstance.fromCache` for the same file with
    // different options. No retry can succeed until the configuration matches,
    // so it must not carry the retryable `ConnectionError` reason.
    category: "Connection",
    message:
      "Connection Error: Can't open a connection to same database file with a different configuration than existing connections",
    reason: "UnknownError",
    retryable: false,
    fallback: "connection"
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

describe("classifyError", () => {
  it.effect("maps every documented DuckDB category to a reason and retry policy", () =>
    Effect.sync(() => {
      for (const testCase of cases) {
        const reason = classify(testCase.message, testCase.fallback ?? "unknown")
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

describe("DuckdbError cause", () => {
  it.effect("keeps the raw message and original cause as a tagged error", () =>
    Effect.sync(() => {
      const original = new Error(`Parser Error: syntax error at or near "SELEC"`)
      const reason = classifyError(original, "DuckdbClient: Failed to execute statement", "execute")
      const cause = causeOf(reason)
      assert.instanceOf(cause, DuckdbError)
      assert.strictEqual(cause._tag, "DuckdbError")
      assert.strictEqual(cause.name, "DuckdbError")
      assert.strictEqual(cause.message, original.message)
      assert.strictEqual(cause.rawMessage, original.message)
      assert.strictEqual(cause.original, original)
      assert.strictEqual(String(cause), `DuckdbError: ${original.message}`)
    }))
})

describe("parseMessage", () => {
  it.effect("extracts categories that contain spaces", () =>
    Effect.sync(() => {
      for (const category of ["Invalid Input", "Resource In Use", "Out of Memory", "Not Implemented"]) {
        const parsed = parseMessage(`${category} Error: detail`)
        assert.strictEqual(parsed.category, category)
        assert.strictEqual(parsed.detail, "detail")
      }
    }))

  it.effect("keeps the LINE position, SQL fragment and caret", () =>
    Effect.sync(() => {
      const parsed = parseMessage(
        `Parser Error: syntax error at or near "SELEC"\n\nLINE 1: SELEC 1\n        ^^^^^`
      )
      assert.strictEqual(parsed.category, "Parser")
      assert.strictEqual(parsed.detail, `syntax error at or near "SELEC"`)
      assert.deepStrictEqual(parsed.location, { line: 1, sql: "SELEC 1", caret: "^^^^^" })
    }))

  it.effect("finds the category after driver context such as failed statement extraction", () =>
    Effect.sync(() => {
      const parsed = parseMessage(
        `Failed to extract statements: Parser Error: syntax error at or near "SELEC"\n\nLINE 1: SELEC 1\n        ^^^^^`
      )
      assert.strictEqual(parsed.category, "Parser")
      assert.strictEqual(parsed.detail, `syntax error at or near "SELEC"`)
    }))

  it.effect("keeps the whole message when there is no category prefix", () =>
    Effect.sync(() => {
      const message = "something went wrong without a DuckDB prefix"
      const parsed = parseMessage(message)
      assert.strictEqual(parsed.category, "Unknown")
      assert.strictEqual(parsed.detail, message)
      assert.strictEqual(parsed.rawMessage, message)
      assert.isUndefined(parsed.location)
    }))
})

describe("log safety", () => {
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
        sanitizeSql("select 'a''b', 'c' from t"),
        `select ${REDACTED_LITERAL}, ${REDACTED_LITERAL} from t`
      )
      assert.strictEqual(sanitizeSql("select 1 from t where x = 1", 10), "select 1 f...")
    }))

  it.effect("sanitizeSql redacts an unterminated literal to the end of the text", () =>
    Effect.sync(() => {
      assert.strictEqual(
        sanitizeSql("select * from t where name = 'secret"),
        `select * from t where name = ${REDACTED_LITERAL}`
      )
    }))

  it.effect("sanitizeSql leaves dollar-quoted bodies alone, the documented limitation", () =>
    Effect.sync(() => {
      // The official PostgreSQL and SQLite drivers do not redact either; the
      // known limitation is part of the contract, not an accident.
      const sql = "select $$hunter2$$, $tag$hunter2$tag$"
      assert.strictEqual(sanitizeSql(sql), sql)
    }))
})
