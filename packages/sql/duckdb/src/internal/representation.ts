/**
 * How a query result is materialized into row objects.
 *
 * **Details**
 *
 * `"js"` reads JavaScript built-ins, `"json"` reads JSON-safe values and
 * `"raw"` reads the driver's `DuckDB*Value` wrappers. The choice only affects
 * how a result is read; the SQL text, binding and execution path are the same
 * in all three modes.
 *
 * The public configuration documents the three literals inline; this module
 * keeps one name for the internal signatures that pass the mode around.
 *
 * @internal
 * @since 4.0.0
 */
export type DuckdbResultRepresentation = "js" | "json" | "raw"
