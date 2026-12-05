/**
 * Counts the native parse/plan work a parameterized execution performs.
 *
 * **Details**
 *
 * DuckDB charges a full parse and plan for every `prepare`, and a second one
 * when the connection re-extracts a statement it has already seen. These cases
 * instrument the driver prototypes and assert one parameterized execution
 * extracts the SQL once and prepares it once, so a regression back to two
 * prepares (the `parameterTypes` prepare followed by the driver's own) fails
 * here instead of only showing up as a slower read path.
 *
 * The counters patch shared prototypes, so every case lives in this one test
 * and resets them between phases.
 *
 * @since 4.0.0
 */
import * as Duckdb from "@duckdb/node-api"
import { assert, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import type * as Scope from "effect/Scope"
import { assertRows, assertSqlError, withClient } from "../utils/index.ts"

interface NativeCalls {
  extractStatements: number
  connectionPrepare: number
  extractedPrepare: number
}

const newCalls = (): NativeCalls => ({
  extractStatements: 0,
  connectionPrepare: 0,
  extractedPrepare: 0
})

const resetCalls = (calls: NativeCalls): void => {
  calls.extractStatements = 0
  calls.connectionPrepare = 0
  calls.extractedPrepare = 0
}

const prepareCount = (calls: NativeCalls): number => calls.connectionPrepare + calls.extractedPrepare

/**
 * Patches the driver prototypes for the duration of `f`. The patch is removed
 * when the effect's scope closes, including on interruption.
 */
const withNativeCalls = <A, E, R>(
  f: (calls: NativeCalls) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.flatMap(
    Effect.acquireRelease(
      Effect.sync(() => {
        const calls = newCalls()
        const connectionProto = Duckdb.DuckDBConnection.prototype
        const extractedProto = Duckdb.DuckDBExtractedStatements.prototype
        const extractStatements = connectionProto.extractStatements
        const prepare = connectionProto.prepare
        const extractedPrepare = extractedProto.prepare

        connectionProto.extractStatements = function(sql) {
          calls.extractStatements += 1
          return extractStatements.call(this, sql)
        }
        connectionProto.prepare = function(sql) {
          calls.connectionPrepare += 1
          return prepare.call(this, sql)
        }
        extractedProto.prepare = function(index) {
          calls.extractedPrepare += 1
          return extractedPrepare.call(this, index)
        }

        return {
          calls,
          restore: () => {
            connectionProto.extractStatements = extractStatements
            connectionProto.prepare = prepare
            extractedProto.prepare = extractedPrepare
          }
        }
      }),
      (instrumentation) => Effect.sync(instrumentation.restore)
    ),
    (instrumentation) => f(instrumentation.calls)
  )

it.effect("parses and plans a parameterized statement once per execution", () =>
  withClient((client) =>
    withNativeCalls((calls) =>
      Effect.gen(function*() {
        resetCalls(calls)
        assertRows(yield* client`select ${1} as value`, [{ value: 1 }])
        assert.strictEqual(calls.extractStatements, 1, "materialized path extracts the statement once")
        assert.strictEqual(prepareCount(calls), 1, "materialized path prepares the statement once")

        resetCalls(calls)
        assertRows(
          yield* client`select ${2} as value`.stream.pipe(Stream.runCollect),
          [{ value: 2 }]
        )
        assert.strictEqual(calls.extractStatements, 1, "streaming path extracts the statement once")
        assert.strictEqual(prepareCount(calls), 1, "streaming path prepares the statement once")

        resetCalls(calls)
        assertRows(yield* client`select 1 as value`, [{ value: 1 }])
        assert.strictEqual(calls.extractStatements, 1, "unparameterized path still checks the statement count")
        assert.strictEqual(prepareCount(calls), 0, "unparameterized path keeps the unprepared fast path")

        // Text the engine cannot extract still reaches the unprepared path so
        // DuckDB, not the driver, reports the failure.
        resetCalls(calls)
        const error = yield* client.unsafe("selec ? as value", [1]).pipe(Effect.flip)
        assertSqlError(error, { reason: "SqlSyntaxError", retryable: false, messageIncludes: "Parser Error" })
      })
    )
  ))
