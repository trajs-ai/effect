/**
 * `COPY ... FROM` bulk loading for DuckDB.
 *
 * **Details**
 *
 * `COPY` is the fastest way to load a CSV, Parquet or JSON file into a table.
 * The source path is always a bind parameter, so a path that comes from user
 * input cannot change the statement — DuckDB reads it as a path (or glob), not
 * as SQL. Option keys are restricted to plain identifiers and option values are
 * rendered as validated literals, because DuckDB does not accept parameters in
 * the `COPY` option list.
 *
 * {@link copyFrom} takes a `DuckdbClient` rather than any `SqlClient`: the
 * statement uses DuckDB syntax, so a client for another dialect must not
 * compile it. The target table is a compiler segment, so
 * `transformQueryNames` applies.
 *
 * @stability unstable
 * @since 4.0.0
 */
import * as Effect from "effect/Effect"
import type { SqlError } from "effect/sql/SqlError"
import type { DuckdbClient } from "./DuckdbClient.ts"
import { compilerOf } from "./internal/compiler.ts"
import { copyFromQuery, type DuckdbCopyFormat } from "./internal/copy.ts"
import { compileAndRun } from "./internal/execute.ts"

/**
 * Options accepted by {@link copyFrom}.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbCopyFromOptions {
  /**
   * Target table. Dotted names are quoted per segment.
   */
  readonly table: string
  /**
   * Source path or glob. It is always bound as a parameter, never interpolated
   * into the SQL text.
   */
  readonly from: string
  /**
   * File format. Omit it to let DuckDB infer the format from the file
   * extension.
   */
  readonly format?: DuckdbCopyFormat | undefined
  /**
   * Read the first line of a CSV/JSON file as column names.
   */
  readonly header?: boolean | undefined
  /**
   * Extra `COPY` options, such as `delim`, `quote`, `nullstr` or
   * `compression`. Keys must be plain identifiers; string values are escaped
   * as SQL string literals.
   */
  readonly options?: Readonly<Record<string, string | number | bigint | boolean>> | undefined
}

/**
 * Executes a `COPY ... FROM` statement against a DuckDB client.
 *
 * **Details**
 *
 * Only a `DuckdbClient` is accepted: the statement is DuckDB syntax and the
 * client's compiler is what renders the target table. Passing a client for
 * another dialect is a type error, and a value that was not created by
 * `DuckdbClient.make` fails with a `SqlError` instead of running DuckDB SQL on
 * it.
 *
 * @stability unstable
 * @category combinators
 * @since 4.0.0
 */
export const copyFrom = (
  client: DuckdbClient,
  options: DuckdbCopyFromOptions
): Effect.Effect<void, SqlError> =>
  compileAndRun(client, "copyFrom", () => copyFromQuery(options, compilerOf(client))).pipe(Effect.asVoid)
