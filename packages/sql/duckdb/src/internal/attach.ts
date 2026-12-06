import { quoteIdentifierSegment, quoteString } from "./sql.ts"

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

/** @internal */
export type DuckdbAttachType =
  | "duckdb"
  | "sqlite"
  | "postgres"
  | "mysql"
  | "iceberg"
  | "delta"
  | "quack"

// Public surface: referenced by `DuckdbClientConfig.attach`, so it cannot be
// stripped from the published types.
/** One database attached to the client's instance at startup. */
export interface DuckdbAttachConfig {
  /** Catalog name used in `catalog.schema.table` references. */
  readonly alias: string
  /** File path or connection string passed to `ATTACH` as a string literal. */
  readonly url: string
  /** Data-source type, required for a remote scheme such as `quack:`. */
  readonly type?: DuckdbAttachType | undefined
  /** `ATTACH` options: booleans become bare options, strings quoted literals. */
  readonly options?: Readonly<Record<string, string | number | boolean>> | undefined
}

/** @internal */
export const attachStatement = (config: DuckdbAttachConfig): string => {
  if (config.alias.trim().length === 0) {
    throw new Error("DuckdbClient: attach alias must be a non-empty identifier")
  }
  if (config.url.length === 0) {
    throw new Error("DuckdbClient: attach url must be a non-empty string")
  }
  if (config.type !== undefined && !ATTACH_TYPES.has(config.type)) {
    throw new Error(
      `DuckdbClient: attach type must be one of ${[...ATTACH_TYPES].join(", ")}, received ${config.type}`
    )
  }

  const options: Array<string> = []
  if (config.type !== undefined) {
    options.push(`type ${config.type}`)
  }
  for (const [key, value] of Object.entries(config.options ?? {})) {
    if (!ATTACH_OPTION_NAME.test(key)) {
      throw new Error(`DuckdbClient: attach option name must be an identifier, received ${JSON.stringify(key)}`)
    }
    const name = key.toLowerCase()
    if (typeof value === "boolean") {
      options.push(value ? name : `${name} false`)
    } else if (typeof value === "number") {
      options.push(`${name} ${value}`)
    } else if (typeof value === "string") {
      options.push(`${name} ${quoteString(value)}`)
    } else {
      throw new Error(
        `DuckdbClient: attach option ${JSON.stringify(key)} must be a string, number or boolean`
      )
    }
  }

  const statement = `attach ${quoteString(config.url)} as ${quoteIdentifierSegment(config.alias)}`
  return options.length === 0 ? statement : `${statement} (${options.join(", ")})`
}
