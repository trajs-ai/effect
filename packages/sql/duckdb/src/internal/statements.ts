import type * as Duckdb from "@duckdb/node-api"
import * as Effect from "effect/Effect"
import { SqlError, SqlSyntaxError } from "effect/sql/SqlError"

/** @internal */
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

/** @internal */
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
