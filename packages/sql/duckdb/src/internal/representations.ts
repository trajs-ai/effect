/**
 * How a query result is materialized, and the driver reader for each choice.
 *
 * **Details**
 *
 * `"js"` reads JavaScript built-ins, `"json"` reads JSON-safe values and
 * `"raw"` reads the driver's `DuckDB*Value` wrappers. The choice only affects
 * how a result is read; the SQL text, binding and execution path are the same
 * in all three modes.
 *
 * Every path that reads rows — the materialized row objects, the value arrays
 * and the streaming chunks — looks its reader up in {@link readersFor} instead
 * of repeating the same ternary chain. Adding a representation means adding one
 * entry to the table.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"

/**
 * Row representation for query results.
 *
 * @internal
 * @since 4.0.0
 */
export type DuckdbResultRepresentation = "js" | "json" | "raw"

/**
 * The three driver readers one representation needs: row objects for the
 * transformed paths, value arrays for `executeValues`, and one chunk iterator
 * for streaming.
 *
 * @internal
 * @since 4.0.0
 */
export interface DuckdbRepresentationReaders {
  readonly rowObjects: (reader: Duckdb.DuckDBResultReader) => ReadonlyArray<object>
  readonly rows: (reader: Duckdb.DuckDBResultReader) => ReadonlyArray<ReadonlyArray<unknown>>
  readonly stream: (result: Duckdb.DuckDBResult) => AsyncIterableIterator<ReadonlyArray<object>>
}

const readers: Record<DuckdbResultRepresentation, DuckdbRepresentationReaders> = {
  js: {
    rowObjects: (reader) => reader.getRowObjectsJS(),
    rows: (reader) => reader.getRowsJS(),
    stream: (result) => result.yieldRowObjectJs()
  },
  json: {
    rowObjects: (reader) => reader.getRowObjectsJson(),
    rows: (reader) => reader.getRowsJson(),
    stream: (result) => result.yieldRowObjectJson()
  },
  raw: {
    rowObjects: (reader) => reader.getRowObjects(),
    rows: (reader) => reader.getRows(),
    stream: (result) => result.yieldRowObjects()
  }
}

/**
 * Returns the readers for one representation.
 *
 * @internal
 * @since 4.0.0
 */
export const readersFor = (representation: DuckdbResultRepresentation): DuckdbRepresentationReaders =>
  readers[representation]

/**
 * Reads one materialized result as row objects, applies the client transform
 * and closes the reader.
 *
 * @internal
 * @since 4.0.0
 */
export const readRows = <A extends object>(
  representation: DuckdbResultRepresentation,
  reader: Duckdb.DuckDBResultReader,
  transformRows: ((rows: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
): ReadonlyArray<A> => {
  try {
    const rows = readersFor(representation).rowObjects(reader) as ReadonlyArray<A>
    return transformRows === undefined ? rows : transformRows(rows)
  } finally {
    reader.closeSync()
  }
}

/**
 * Reads one materialized result as value arrays and closes the reader.
 *
 * @internal
 * @since 4.0.0
 */
export const readValues = (
  representation: DuckdbResultRepresentation,
  reader: Duckdb.DuckDBResultReader
): ReadonlyArray<ReadonlyArray<unknown>> => {
  try {
    return readersFor(representation).rows(reader)
  } finally {
    reader.closeSync()
  }
}

/**
 * Returns the chunk iterator for one streaming result.
 *
 * @internal
 * @since 4.0.0
 */
export const streamRows = (
  representation: DuckdbResultRepresentation,
  result: Duckdb.DuckDBResult
): AsyncIterableIterator<ReadonlyArray<object>> => readersFor(representation).stream(result)
