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
export const sanitizeSql = (sql: string, maxLength = 200): string => {
  let redacted = ""
  let index = 0
  while (index < sql.length) {
    if (sql[index] !== "'") {
      redacted += sql[index]
      index++
      continue
    }
    // Skip the literal, honoring SQL's doubled-quote escape.
    redacted += REDACTED_LITERAL
    index++
    while (index < sql.length) {
      if (sql[index] === "'") {
        if (sql[index + 1] === "'") {
          index += 2
          continue
        }
        index++
        break
      }
      index++
    }
  }
  return redacted.length <= maxLength ? redacted : `${redacted.slice(0, maxLength)}...`
}
