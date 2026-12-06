/**
 * SQL text helpers for the DuckDB driver.
 *
 * **Details**
 *
 * Every place that embeds a caller-supplied identifier or string literal in SQL
 * text built by the driver goes through this module: the startup `attach`, the
 * migrator dump and the `copy` option list. Both helpers double the quote
 * character the SQL standard escapes with, so a value cannot terminate the
 * literal or identifier it is placed in. `quoteIdentifierSegment` treats its
 * input as one name; dotted table references are rendered by the statement
 * compiler, not here.
 *
 * @internal
 * @since 4.0.0
 */

/**
 * Renders `value` as a single quoted SQL identifier, doubling embedded double
 * quotes and leaving dots inside the name.
 *
 * @internal
 * @since 4.0.0
 */
export const quoteIdentifierSegment = (value: string): string => `"${value.replaceAll("\"", "\"\"")}"`

/**
 * Renders `value` as a SQL string literal, doubling embedded single quotes.
 *
 * @internal
 * @since 4.0.0
 */
export const quoteString = (value: string): string => `'${value.replaceAll("'", "''")}'`
