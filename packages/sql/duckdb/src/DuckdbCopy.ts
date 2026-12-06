/**
 * `COPY ... FROM` bulk loading for DuckDB. The source path is always a bind
 * parameter, so a path from user input cannot change the statement; options are
 * rendered as validated literals because DuckDB does not accept parameters in
 * the `COPY` option list.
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
   * Source path or glob, always bound as a parameter.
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
   * Extra `COPY` options, such as `delim`, `quote`, `nullstr` or `compression`.
   * Keys must be plain identifiers; string values are escaped as SQL string
   * literals.
   */
  readonly options?: Readonly<Record<string, string | number | bigint | boolean>> | undefined
}

/**
 * Executes a `COPY ... FROM` statement against a DuckDB client.
 *
 * **Details**
 *
 * Only a `DuckdbClient` is accepted: the statement is DuckDB syntax and the
 * client's compiler renders the target table, so `transformQueryNames` applies.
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
