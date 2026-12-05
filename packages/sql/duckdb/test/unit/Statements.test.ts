/**
 * Unit coverage for the single-statement rule the driver applies before it
 * executes or streams compiled SQL.
 *
 * **Details**
 *
 * DuckDB's own parser is the authority on statement boundaries, so these cases
 * compare the driver's accept/reject decision with
 * `DuckDBConnection.extractStatements(sql).count`: a statement is rejected
 * exactly when the engine counts more than one. Literals, comments,
 * dollar-quoted strings and `E'...'` backslash escapes are the shapes where
 * the driver and the engine have historically disagreed.
 *
 * The comparison opens a raw connection only to ask the engine for its count;
 * the SQL itself always runs through the public client.
 *
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import { assert, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import type { TestClient } from "../utils/index.ts"
import { withClient, withRawConnection } from "../utils/index.ts"

const shapes: ReadonlyArray<string> = [
  "",
  "   ",
  "-- only a comment",
  ";",
  ";;;",
  "select 1",
  "select 1;",
  "select 1; ;",
  "; select 1",
  "select 1; select 2",
  String.raw`select E'it\'s'; select 2`,
  String.raw`select E'it\'s; fine' as value`,
  String.raw`select E'\\' as value, 1 as n`,
  "select ';' as value",
  "select 'a'';b' as value",
  "select $$;$$ as value",
  "select $tag$; $tag$ as value",
  "select 1 -- ; not a separator",
  "select 1 /* ; not a separator */ + 1",
  "select 1 as \"a;b\""
]

const isMultipleStatementsError = (error: SqlError): boolean =>
  error.reason._tag === "SqlSyntaxError" && String(error.message).includes("multiple SQL statements")

const executeDecision = (client: TestClient, sql: string) =>
  client.unsafe(sql).pipe(
    Effect.as(false),
    Effect.catch((error) => Effect.succeed(isMultipleStatementsError(error)))
  )

const streamDecision = (client: TestClient, sql: string) =>
  client.unsafe(sql).stream.pipe(
    Stream.runDrain,
    Effect.as(false),
    Effect.catch((error) => Effect.succeed(isMultipleStatementsError(error)))
  )

const engineSplits = (connection: Duckdb.DuckDBConnection, sql: string) =>
  Effect.promise(() =>
    connection.extractStatements(sql).then(
      (extracted) => extracted.count > 1,
      () => false
    )
  )

it.effect("rejects exactly what DuckDB parses as multiple statements", () =>
  withClient((client) =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        for (const sql of shapes) {
          const expected = yield* engineSplits(connection, sql)
          assert.strictEqual(yield* executeDecision(client, sql), expected, sql)
        }
      })
    )
  ))

it.effect("applies the same statement rule to the streaming path", () =>
  withClient((client) =>
    withRawConnection((connection) =>
      Effect.gen(function*() {
        for (const sql of shapes) {
          const expected = yield* engineSplits(connection, sql)
          assert.strictEqual(yield* streamDecision(client, sql), expected, sql)
        }
      })
    )
  ))
