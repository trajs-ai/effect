import type * as Duckdb from "@duckdb/node-api"
import type * as Arr from "effect/Array"
import * as Channel from "effect/Channel"
import * as Effect from "effect/Effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import * as Stream from "effect/Stream"
import { DuckdbCodecError } from "../DuckdbTypeCodec.ts"
import { classifyError } from "./classify.ts"
import { type DuckdbResultRepresentation, streamRows } from "./representations.ts"

/** @internal */
export interface StreamState {
  done: boolean
  inflight: Promise<unknown> | undefined
}

/** @internal */
export const newStreamState = (): StreamState => ({ done: false, inflight: undefined })

// Wraps one of the driver's row-object iterators to record the pull in flight;
// tracking only observes the iterator, the driver still does the fetching and
// decoding.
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

// Transforming a chunk before it is emitted keeps the same contract as the
// materialized paths, where the transform receives the whole row array. Empty
// results are dropped because a stream chunk cannot be empty.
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

/** @internal */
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

/** @internal */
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
