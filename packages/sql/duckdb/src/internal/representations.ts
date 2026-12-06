import type * as Duckdb from "@duckdb/node-api"

/** @internal */
export type DuckdbResultRepresentation = "js" | "json" | "raw"

/** @internal */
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

/** @internal */
export const readersFor = (representation: DuckdbResultRepresentation): DuckdbRepresentationReaders =>
  readers[representation]

/** @internal */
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

/** @internal */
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

/** @internal */
export const streamRows = (
  representation: DuckdbResultRepresentation,
  result: Duckdb.DuckDBResult
): AsyncIterableIterator<ReadonlyArray<object>> => readersFor(representation).stream(result)
