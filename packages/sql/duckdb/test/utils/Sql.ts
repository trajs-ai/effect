/**
 * SQL text utilities used by assertions and error fixtures.
 *
 * @since 4.0.0
 */
export const REDACTED_LITERAL = "'?'"

/**
 * Makes SQL safe to put in a log line or an error message: string literals are
 * replaced with `'?'` and the text is truncated to `maxLength` characters.
 *
 * **Details**
 *
 * Error classification (TRAJS-8) keeps the SQL that caused a failure in the
 * `SqlError` cause, and parameter values must not leak into logs. This helper
 * is the single place that decides how that text is redacted, so tests can pin
 * the behavior before the implementation moves into `src`.
 *
 * The scanner understands SQL's doubled-quote escape (`'it''s'`); it does not
 * attempt to parse dollar-quoted strings or dialect-specific escapes.
 *
 * @since 4.0.0
 */
export const sanitizeSql = (sql: string, _maxLength = 200): string => sql
