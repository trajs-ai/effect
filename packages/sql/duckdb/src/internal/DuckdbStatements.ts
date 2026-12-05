/**
 * Statement-shape helpers for the DuckDB driver.
 *
 * **Details**
 *
 * A DuckDB prepared statement can only contain one SQL statement, while an
 * unprepared `run` executes a whole script and returns the last result. The
 * driver therefore has to tell the two shapes apart before it executes a
 * compiled statement. The scanner below is deliberately lexical: it only
 * understands quoting and comments, and never rewrites the SQL, so Friendly
 * SQL survives untouched.
 *
 * @internal
 * @since 4.0.0
 */

const isWhitespace = (char: string): boolean => char === " " || char === "\t" || char === "\n" || char === "\r"

const dollarQuoteTag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/

/**
 * Skips a quoted region, including doubled closing quotes, and returns the
 * index just after it. An unterminated region consumes the rest of the input.
 */
const skipQuoted = (sql: string, start: number, quote: string): number => {
  let index = start + 1
  while (index < sql.length) {
    if (sql[index] === quote) {
      if (sql[index + 1] === quote) {
        index += 2
        continue
      }
      return index + 1
    }
    index++
  }
  return index
}

/**
 * Reports whether `sql` contains more than one statement.
 *
 * Semicolons inside single-quoted strings, quoted identifiers, line comments,
 * block comments and dollar-quoted strings do not separate statements. A
 * trailing semicolon does not turn one statement into two.
 *
 * @internal
 * @since 4.0.0
 */
export const hasMultipleStatements = (sql: string): boolean => {
  let index = 0
  let statements = 0
  let hasContent = false

  while (index < sql.length) {
    const char = sql[index]

    if (char === "'" || char === "\"") {
      hasContent = true
      index = skipQuoted(sql, index, char)
      continue
    }

    if (char === "-" && sql[index + 1] === "-") {
      index += 2
      while (index < sql.length && sql[index] !== "\n") {
        index++
      }
      continue
    }

    if (char === "/" && sql[index + 1] === "*") {
      const end = sql.indexOf("*/", index + 2)
      index = end === -1 ? sql.length : end + 2
      continue
    }

    if (char === "$") {
      const match = dollarQuoteTag.exec(sql.slice(index))
      if (match !== null) {
        const tag = match[0]
        const end = sql.indexOf(tag, index + tag.length)
        hasContent = true
        index = end === -1 ? sql.length : end + tag.length
        continue
      }
    }

    if (char === ";") {
      if (hasContent) {
        statements++
        if (statements > 1) {
          return true
        }
      }
      hasContent = false
      index++
      continue
    }

    if (!isWhitespace(char)) {
      hasContent = true
    }
    index++
  }

  if (hasContent) {
    statements++
  }
  return statements > 1
}
