/**
 * Barrel for the DuckDB test fixtures and assertions.
 *
 * This directory is excluded from Vitest collection by the root config
 * (`**\/test\/utils\/**`), so only helpers live here; their self-tests are in
 * `test/infrastructure/`.
 *
 * @since 4.0.0
 */
export * from "./Assertions.ts"
export * from "./Database.ts"
export * from "./Faults.ts"
export * from "./Quack.ts"
export * from "./Sql.ts"
export * from "./Versions.ts"
