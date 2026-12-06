/**
 * Streaming results and the in-flight tracking their finalizer needs.
 *
 * **Details**
 *
 * A streaming result is pulled one native chunk at a time, and the connection
 * stays busy until the result is read to the end or destroyed. The scope
 * finalizer therefore interrupts the engine when the consumer stops early,
 * waits for the pull that is currently in flight and only then destroys the
 * result: releasing the connection before that surfaces `Resource In Use`.
 *
 * `Channel.fromAsyncIterable` cannot surface the pending `next()` to the
 * finalizer, so {@link trackIterator} observes the driver's iterator and
 * records that promise in a {@link StreamState} the finalizer can wait on.
 *
 * @internal
 * @since 4.0.0
 */
import type * as Duckdb from "@duckdb/node-api"
import type * as Arr from "effect/Array"
import * as Channel from "effect/Channel"
import * as Effect from "effect/Effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import * as Stream from "effect/Stream"
import { DuckdbCodecError } from "../DuckdbTypeCodec.ts"
import { classifyError } from "./classify.ts"
import { type DuckdbResultRepresentation, streamRows } from "./representations.ts"

/**
 * Mutable bookkeeping for one streaming result: whether the engine has no more
 * rows, and the pull that is currently in flight (so the scope finalizer can
 * wait for it before destroying the result).
 *
 * @internal
 * @since 4.0.0
 */
export interface StreamState {
  done: boolean
  inflight: Promise<unknown> | undefined
}

/**
 * Creates the bookkeeping for one streaming result.
 *
 * @internal
 * @since 4.0.0
 */
export const newStreamState = (): StreamState => ({ done: false, inflight: undefined })

/**
 * Wraps one of the driver's row-object iterators to record the pull in flight.
 *
 * Tracking only observes the iterator; the driver still does the fetching and
 * decoding.
 */
const trackIterator = <A>(
  iterator: AsyncIterableIterator<A>,
  state: StreamState
): AsyncIterableIterator<A> => ({
  [Symbol.asyncIterator]() {
    return this
  },
  next() {
    const next = iterator.next()
    state.inflight = next
    next.then(
      (result) => {
        if (state.inflight === next) {
          state.inflight = undefined
        }
        if (result.done) {
          state.done = true
        }
      },
      () => {
        if (state.inflight === next) {
          state.inflight = undefined
        }
      }
    )
    return next
  },
  return(value) {
    return iterator.return ? iterator.return(value) : Promise.resolve({ done: true, value })
  }
})

/**
 * Applies the client's `transformRows` to each native chunk.
 *
 * Transforming the chunk before it is emitted keeps the same contract as the
 * materialized paths, where the transform receives the whole row array.
 * Empty results are dropped because a stream chunk cannot be empty.
 */
async function* transformChunks<A extends object>(
  iterator: AsyncIterableIterator<ReadonlyArray<A>>,
  transformRows: ((rows: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
): AsyncIterableIterator<Arr.NonEmptyReadonlyArray<A>> {
  for await (const rows of iterator) {
    const transformed = transformRows ? transformRows(rows) : rows
    if (transformed.length > 0) {
      yield transformed as Arr.NonEmptyReadonlyArray<A>
    }
  }
}

/**
 * Streams a `DuckDBResult` through the reader for `representation`.
 *
 * **Details**
 *
 * The driver's iterators emit one array per native chunk (2,048 rows for a
 * range scan) and hand the rows downstream before the next fetch, so the
 * driver never holds more than one chunk. The arrays are used as the stream's
 * chunks directly, through `Channel.fromAsyncIterable` + `Stream.fromChannel`,
 * which preserves DuckDB's 2,048-row boundaries that `Stream.chunks` observes.
 *
 * The result itself is closed by {@link releaseStream}.
 *
 * @internal
 * @since 4.0.0
 */
export const readStream = (
  result: Duckdb.DuckDBResult,
  state: StreamState,
  representation: DuckdbResultRepresentation,
  transformRows: (<A extends object>(row: ReadonlyArray<A>) => ReadonlyArray<A>) | undefined
): Stream.Stream<object, SqlError> =>
  Stream.fromChannel(
    Channel.fromAsyncIterable(
      trackIterator(transformChunks(streamRows(representation, result), transformRows), state),
      (cause) =>
        new SqlError({
          reason: cause instanceof DuckdbCodecError
            ? new UnknownError({ message: cause.message, operation: "stream", cause })
            : classifyError(cause, "DuckdbClient: Failed to read a streamed chunk", "stream")
        })
    )
  )

/**
 * Releases a streaming result at the end of its scope.
 *
 * A finalizer cannot be interrupted, so this interrupts the engine, waits for
 * any in-flight fetch to settle, then destroys the result. Releasing the
 * connection before that would surface `Resource In Use Error` on the next
 * statement.
 *
 * @internal
 * @since 4.0.0
 */
export const releaseStream = (
  connection: Duckdb.DuckDBConnection,
  result: Duckdb.DuckDBResult,
  state: StreamState
): Effect.Effect<void> =>
  Effect.gen(function*() {
    if (!state.done) {
      connection.interrupt()
    }
    const inflight = state.inflight
    if (inflight !== undefined) {
      yield* Effect.promise(() => inflight.then(() => undefined, () => undefined))
    }
    result.closeSync()
  })
