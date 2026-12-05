/**
 * SQL text utilities used by assertions and error fixtures.
 *
 * **Details**
 *
 * The implementation lives in `src/DuckdbError.ts` because error
 * classification needs the same redaction before a message reaches a log line.
 * This module only re-exports it, so fixtures and tests cannot drift from the
 * behavior the driver ships.
 *
 * @since 4.0.0
 */
export { REDACTED_LITERAL, sanitizeSql } from "@effect/sql-duckdb/DuckdbError"
