/**
 * SQL text helpers for the DuckDB driver.
 *
 * **Details**
 *
 * Statements the driver builds itself, such as the `ATTACH` executed at
 * startup, embed a caller-supplied alias or URL in SQL text. Both helpers
 * double the quote character the SQL standard escapes with, so a value cannot
 * terminate the literal or identifier it is placed in.
 *
 * @internal
 * @since 4.0.0
 */

/**
 * Renders `value` as a SQL string literal, doubling embedded single quotes.
 *
 * @internal
 * @since 4.0.0
 */
export const sqlStringLiteral = (value: string): string => `'${value.replaceAll("'", "''")}'`

/**
 * Renders `value` as a quoted SQL identifier, doubling embedded double quotes.
 *
 * @internal
 * @since 4.0.0
 */
export const sqlIdentifier = (value: string): string => `"${value.replaceAll("\"", "\"\"")}"`
