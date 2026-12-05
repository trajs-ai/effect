/**
 * Integration coverage for the statement span a DuckDB query emits.
 *
 * **Details**
 *
 * The compiler and client must agree with the ClickHouse driver on the
 * OpenTelemetry attributes the shared SQL layer writes: `db.query.text` is the
 * compiled SQL, `effect.sql.method` names the execution method, and the client
 * contributes the driver identity and namespace. The test records spans with a
 * real tracer and inspects the statement span.
 *
 * @since 4.0.0
 */
import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import * as Tracer from "effect/Tracer"
import { withClient } from "../utils/index.ts"

const recording = () => {
  const spans: Array<Tracer.NativeSpan> = []
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return { spans, tracer }
}

it.effect("records the compiled SQL and execution method on the query span", () => {
  const { spans, tracer } = recording()
  return withClient((client) =>
    Effect.gen(function*() {
      yield* client`select ${1} as value`
      const span = spans.find((span) => span.attributes.has("db.query.text"))
      assert.ok(span, "expected a span carrying db.query.text")
      assert.strictEqual(span.attributes.get("db.query.text"), "select ? as value")
      assert.strictEqual(span.attributes.get("effect.sql.method"), "execute")
      assert.strictEqual(span.attributes.get("db.system.name"), "duckdb")
      assert.strictEqual(span.attributes.get("db.namespace"), ":memory:")
    })
  ).pipe(Effect.withTracer(tracer))
})
