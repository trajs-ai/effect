/**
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
import { assert } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type { SqlError } from "effect/sql/SqlError"
import type { Statement as SqlStatement } from "effect/sql/Statement"
import * as Stream from "effect/Stream"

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
