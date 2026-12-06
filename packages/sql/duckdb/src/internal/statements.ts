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
