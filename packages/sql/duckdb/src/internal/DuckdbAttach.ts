/**
 * `ATTACH` statement construction for the databases a client mounts at startup.
 *
 * **Details**
 *
 * One {@link DuckdbAttachConfig} becomes exactly one statement, so the client
 * can execute the attachments in order before its first user statement. The
 * alias and URL are quoted through {@link sqlIdentifier} / {@link sqlStringLiteral},
 * so neither can add SQL tokens; the rest of the validation rejects a
 * configuration that cannot produce one safe statement.
 *
 * @internal
 * @since 4.0.0
 */
import { sqlIdentifier, sqlStringLiteral } from "./DuckdbSql.ts"

const ATTACH_TYPES: ReadonlySet<string> = new Set([
  "duckdb",
  "sqlite",
  "postgres",
  "mysql",
  "iceberg",
  "delta",
  "quack"
])

const ATTACH_OPTION_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Data-source types DuckDB can attach.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export type DuckdbAttachType =
  | "duckdb"
  | "sqlite"
  | "postgres"
  | "mysql"
  | "iceberg"
  | "delta"
  | "quack"

/**
 * One database attached to the client's instance at startup.
 *
 * **Details**
 *
 * `url` is whatever DuckDB's `ATTACH` accepts for the chosen `type`: a file
 * path for `duckdb` and `sqlite`, a Quack RPC URI such as
 * `quack:host:port` for `quack`, or a connection string for `postgres`,
 * `mysql`, `iceberg` and `delta`. `options` become `ATTACH` options, for
 * example `{ read_only: true }` or `{ token: "..." }` for Quack.
 *
 * `ATTACH` is a catalog-level operation, so the attached databases are visible
 * on every connection the client leases, including pooled strategies.
 *
 * @stability unstable
 * @category models
 * @since 4.0.0
 */
export interface DuckdbAttachConfig {
  /**
   * Catalog name used in `catalog.schema.table` references.
   */
  readonly alias: string
  /**
   * File path or connection string passed to `ATTACH` as a string literal.
   */
  readonly url: string
  /**
   * Data-source type. DuckDB can infer it from some URLs, but an explicit type
   * is required for a remote scheme such as `quack:` and prevents a file
   * extension from choosing the wrong scanner.
   */
  readonly type?: DuckdbAttachType | undefined
  /**
   * `ATTACH` options. Booleans become bare options (`READ_ONLY`), strings become
   * quoted literals (`TOKEN 'secret'`) and numbers are emitted as-is.
   */
  readonly options?: Readonly<Record<string, string | number | boolean>> | undefined
}

/**
 * Turns one attachment configuration into the `ATTACH` statement the client
 * executes at startup.
 *
 * **Details**
 *
 * The alias is quoted as an identifier and the URL as a string literal, with
 * embedded quotes doubled, so neither can add SQL tokens. `type` becomes
 * `TYPE <name>` — DuckDB otherwise infers the scanner from the URL, which fails
 * for a remote `quack:` URI. Option names are validated and upper-cased;
 * booleans become bare options (`READ_ONLY`), strings are quoted and numbers are
 * emitted as-is.
 *
 * **Example** (Attaching a Quack server)
 *
 * ```ts
 * attachStatement({
 *   alias: "remote",
 *   url: "quack:127.0.0.1:9494",
 *   type: "quack",
 *   options: { token: "secret" }
 * })
 * // ATTACH 'quack:127.0.0.1:9494' AS "remote" (TYPE quack, TOKEN 'secret')
 * ```
 *
 * An invalid configuration throws, because it cannot produce one safe
 * statement; the client validates its `attach` entries before opening the
 * database and reports a bad entry as an `UnknownError` `SqlError` instead of
 * a defect.
 *
 * @stability unstable
 * @category converting
 * @since 4.0.0
 */
export const attachStatement = (config: DuckdbAttachConfig): string => {
  if (config.alias.trim().length === 0) {
    throw new Error("DuckdbClient: attach alias must be a non-empty identifier")
  }
  if (config.url.length === 0) {
    throw new Error("DuckdbClient: attach url must be a non-empty string")
  }
  if (config.type !== undefined && !ATTACH_TYPES.has(config.type)) {
    throw new Error(
      `DuckdbClient: attach type must be one of ${[...ATTACH_TYPES].join(", ")}, received ${String(config.type)}`
    )
  }

  const options: Array<string> = []
  if (config.type !== undefined) {
    options.push(`TYPE ${config.type}`)
  }
  for (const [key, value] of Object.entries(config.options ?? {})) {
    if (!ATTACH_OPTION_NAME.test(key)) {
      throw new Error(`DuckdbClient: attach option name must be an identifier, received ${JSON.stringify(key)}`)
    }
    const name = key.toUpperCase()
    if (typeof value === "boolean") {
      options.push(value ? name : `${name} FALSE`)
    } else if (typeof value === "number") {
      options.push(`${name} ${value}`)
    } else if (typeof value === "string") {
      options.push(`${name} ${sqlStringLiteral(value)}`)
    } else {
      throw new Error(
        `DuckdbClient: attach option ${JSON.stringify(key)} must be a string, number or boolean`
      )
    }
  }

  const statement = `ATTACH ${sqlStringLiteral(config.url)} AS ${sqlIdentifier(config.alias)}`
  return options.length === 0 ? statement : `${statement} (${options.join(", ")})`
}
