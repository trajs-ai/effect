/**
 * Error contract: the classification table, retry policy for failures DuckDB
 * really raises, and SQL redaction before a message reaches a log line.
 */
import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import type { SqlError, SqlErrorReason } from "effect/sql/SqlError"
import { classifyError, type DuckdbError } from "../src/internal/classify.ts"
import { REDACTED_LITERAL, sanitizeSql } from "../src/internal/errorMessage.ts"
import type { TempDatabase } from "./utils.ts"
import { assertSqlError, rawConnection, withFileClient } from "./utils.ts"

const classify = (cause: unknown, fallback: "connection" | "unknown" = "unknown"): SqlErrorReason =>
  classifyError(cause, "DuckdbClient: Failed to execute statement", "execute", fallback)

const causeOf = (reason: SqlErrorReason): DuckdbError => reason.cause as DuckdbError

describe("classification", () => {
  it.effect("maps every documented DuckDB category to a reason and retry policy", () =>
    Effect.sync(() => {
      const cases: ReadonlyArray<
        readonly [message: string, reason: string, retryable: boolean, fallback?: "connection"]
      > = [
        ["Parser Error: syntax error at or near \"SELEC\"", "SqlSyntaxError", false],
        ["Binder Error: Referenced column \"x\" not found in FROM clause!", "SqlSyntaxError", false],
        ["Catalog Error: Table with name t does not exist!", "SqlSyntaxError", false],
        ["Constraint Error: Duplicate key \"id: 1\" violates primary key constraint.", "UniqueViolation", false],
        ["Constraint Error: NOT NULL constraint failed: t.id", "ConstraintError", false],
        ["Conversion Error: Could not convert string 'abc' to INT32", "UnknownError", false],
        ["Invalid Input Error: Authentication failed", "AuthenticationError", false],
        [
          "Invalid Input Error: Cannot execute statement of type \"INSERT\" on database \"ro\" which is attached in read-only mode!",
          "AuthorizationError",
          false
        ],
        ["TransactionContext Error: Current transaction is aborted (please ROLLBACK)", "UnknownError", false],
        ["TransactionContext Error: Conflict on update!", "SerializationError", true],
        [
          "TransactionContext Error: Failed to commit: Catalog write-write conflict on create with \"t\"",
          "SerializationError",
          true
        ],
        // A detail that only mentions a conflicting dependency is not retryable.
        ["TransactionContext Error: Failed to commit: conflicting dependency for table \"t\"", "UnknownError", false],
        [
          "TransactionContext Error: Failed to commit: PRIMARY KEY or UNIQUE constraint violation: duplicate key \"1\"",
          "UniqueViolation",
          false
        ],
        [
          "Connection Error: Can't open a connection to same database file with a different configuration than existing connections",
          "UnknownError",
          false,
          "connection"
        ],
        ["INTERRUPT Error: Interrupted!", "UnknownError", false],
        ["Resource In Use Error: Unique file handle conflict: Cannot attach \"second_attach\"", "UnknownError", false],
        ["IO Error: No files found that match the pattern \"out.csv\"", "ConnectionError", true],
        [
          "IO Error: Could not set lock on file \"test.duckdb\": Conflicting lock is held in another process",
          "LockTimeoutError",
          true
        ],
        ["HTTP Error: Failed to download extension", "ConnectionError", true],
        ["Out of Memory Error: failed to allocate data of size 1.0 GiB", "UnknownError", false],
        ["Permission Error: Cannot access file", "AuthorizationError", false],
        ["Not Implemented Error: feature not supported", "UnknownError", false],
        ["Internal Error: unexpected failure in the optimizer", "UnknownError", false]
      ]
      for (const [message, tag, retryable, fallback] of cases) {
        const reason = classify(message, fallback ?? "unknown")
        assert.strictEqual(reason._tag, tag, message)
        assert.strictEqual(reason.isRetryable, retryable, message)
        assert.strictEqual(causeOf(reason).rawMessage, message)
      }
    }))

  it.effect("keeps an unknown category text instead of dropping it", () =>
    Effect.sync(() => {
      const reason = classify("Frobnicator Error: the engine invented a new failure")
      assert.strictEqual(reason._tag, "UnknownError")
      assert.isFalse(reason.isRetryable)
      assert.strictEqual(causeOf(reason).category, "Frobnicator")
      assert.include(String(reason.message), "Frobnicator")
    }))
})

describe("real engine failures", () => {
  interface Fault {
    readonly statements: (database: TempDatabase) => ReadonlyArray<string>
    readonly category: string
    readonly reason: string
    readonly retryable: boolean
  }

  const faults: Record<string, Fault> = {
    parser: { statements: () => ["SELEC 1"], category: "Parser", reason: "SqlSyntaxError", retryable: false },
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
      retryable: false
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

  it.effect("classifies failures raised by a real database", () =>
    Effect.forEach(
      Object.entries(faults),
      ([name, fault]) =>
        withFileClient((client, database) =>
          Effect.gen(function*() {
            const error = yield* Effect.forEach(
              fault.statements(database),
              (statement) => client.unsafe(statement),
              { discard: true }
            ).pipe(
              Effect.matchEffect({
                onFailure: (error) => Effect.succeed(error as SqlError),
                onSuccess: () => Effect.die(`expected the ${name} fault to fail`)
              })
            )
            assertSqlError(error, { reason: fault.reason, retryable: fault.retryable }, name)
            assert.strictEqual(causeOf(error.reason).category, fault.category, name)
            assert.include(causeOf(error.reason).rawMessage, `${fault.category} Error:`, name)
          })
        ),
      { discard: true }
    ))

  it.effect("names the unread-result state instead of reporting a generic failure", () =>
    Effect.gen(function*() {
      const connection = yield* rawConnection()
      const reader = yield* Effect.promise(() =>
        connection.streamAndReadUntil("select * from range(100000) r(i)", 2048)
      )
      const cause = yield* Effect.tryPromise({
        try: () => connection.run("select 1"),
        catch: (cause) => cause
      }).pipe(
        Effect.matchEffect({
          onFailure: Effect.succeed,
          onSuccess: () => Effect.die("expected the statement to fail")
        }),
        Effect.ensuring(Effect.sync(() => reader.closeSync()))
      )
      const reason = classify(cause)
      assert.strictEqual(reason._tag, "UnknownError")
      assert.isFalse(reason.isRetryable)
      assert.strictEqual(causeOf(reason).category, "Resource In Use")
      assert.match(String(reason.message), /drain or destroy/i)
    }))
})

describe("log safety", () => {
  it.effect("redacts literals, keeps quoted identifiers and truncates the logged message", () =>
    Effect.sync(() => {
      assert.strictEqual(
        sanitizeSql("select * from users where name = 'secret' and token = 'a''b'"),
        `select * from users where name = ${REDACTED_LITERAL} and token = ${REDACTED_LITERAL}`
      )
      assert.strictEqual(
        sanitizeSql(`select "name" from users where id = 42`),
        `select "name" from users where id = 42`
      )
      assert.strictEqual(sanitizeSql("select 1 from t where " + "x".repeat(50), 20), "select 1 from t wher...")
      const dollars = "select $$hunter2$$, $tag$hunter2$tag$"
      assert.strictEqual(sanitizeSql(dollars), dollars)

      const reason = classify(
        `Conversion Error: Could not convert string 'hunter2' to INT32\n\nLINE 1: select 'hunter2'::integer`
      )
      assert.notInclude(String(reason.message), "hunter2")
      assert.include(String(reason.message), "Conversion Error")
      assert.include(causeOf(reason).rawMessage, "hunter2")

      const long = classify(`Invalid Input Error: ${"x".repeat(2000)}`)
      assert.isAtMost(String(long.message).length, 300)
      assert.include(causeOf(long).rawMessage, "x".repeat(2000))
    }))
})
