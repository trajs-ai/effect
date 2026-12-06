/**
 * Statement-shape helpers for the DuckDB driver.
 *
 * **Details**
 *
 * A DuckDB prepared statement can only contain one SQL statement, while an
 * unprepared `run` executes a whole script and returns the last result. The
 * driver therefore has to tell the two shapes apart before it executes a
 * compiled statement. Instead of re-implementing DuckDB's lexer, it asks the
 * engine: `DuckDBConnection.extractStatements` reports how the parser splits
 * the input, so string literals (`'...'`, `E'...'`, `$$...$$`), comments and
 * quoted identifiers are exactly whatever the engine says they are.
 *
 * The extracted statements are returned rather than just their count, because
 * the parameterized path prepares its statement from the same parse instead of
 * asking the engine to extract it again.
 *
 * @internal
 * @since 4.0.0
 */

import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { SqlError, SqlSyntaxError } from "effect/sql/SqlError"

/**
 * Extracts the statements DuckDB's parser sees in `sql`.
 *
 * Returns `undefined` when the engine cannot extract statements, which happens
 * for empty input and for syntax errors. The caller then lets execution report
 * the real failure, so DuckDB's own message and classification are preserved.
 *
 * @internal
 * @since 4.0.0
 */
export const extractStatements = (
  connection: Duckdb.DuckDBConnection,
  sql: string
): Effect.Effect<Duckdb.DuckDBExtractedStatements | undefined> =>
  Effect.promise(() =>
    connection.extractStatements(sql).then(
      (extracted) => extracted,
      () => undefined
    )
  )

/**
 * The error a compiled statement gets when its text parses as more than one
 * SQL statement.
 *
 * **Details**
 *
 * `SqlClient` promises one statement per prepared execution, so a script must
 * go through the unprepared path, which returns only the last result. Refusing
 * the call keeps a script from silently discarding the earlier results.
 *
 * @internal
 * @since 4.0.0
 */
export const multipleStatementsError = (sql: string): SqlError =>
  new SqlError({
    reason: new SqlSyntaxError({
      message: "DuckdbClient: a statement cannot contain multiple SQL statements. " +
        "Run the script through executeUnprepared (`sql.unsafe(...).unprepared`) or execute each statement separately. " +
        `Received: ${sql.length > 160 ? `${sql.slice(0, 157)}...` : sql}`,
      cause: undefined,
      operation: "execute"
    })
  })
