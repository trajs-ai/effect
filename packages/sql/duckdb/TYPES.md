# DuckDB types and JavaScript values

This document is the contract for how `@effect/sql-duckdb` turns DuckDB values
into JavaScript and back. It covers the three result representations, the
encoding rules, how a parameter's type is found, duplicate column names, the
`SqlSchema` / `SqlModel` boundary, and the limitations that are still real on
`@duckdb/node-api@2.0.1-r.1` / DuckDB `2.0.1`.

Every row below was verified against the pinned engine and client in
`test/integration/TypeCodec.test.ts` (write → read) and
`test/unit/TypeCodec.test.ts` (encoding and decoding tables). The driver facts
come from the [Node.js Neo client documentation](https://duckdb.org/docs/2.0/clients/node_neo/overview)
and the project's DuckDB 2.0 type panorama (§5) and behavior record.

## Quick start

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"

const program = Effect.gen(function*() {
  const sql = yield* DuckdbClient.make({ filename: ":memory:" })
  yield* sql`create table events (id integer, at timestamp, payload blob)`
  yield* sql`insert into events values (${1}, ${new Date()}, ${new Uint8Array([1, 2])})`
  const rows = yield* sql`select * from events`
  return rows
})
```

`Date` is bound as `TIMESTAMP` here because the target column fixes the
parameter type. Without a column type or a cast, a `Date`, array, object or
`Uint8Array` fails with an explicit `DuckdbCodecError` instead of the driver's
`Cannot create values of type ANY`.

## Result representations

`DuckdbClientConfig.resultRepresentation` selects the reader used to
materialize rows. It defaults to `"js"` and only affects reads: the compiled
SQL, the bind parameters and the execution path are identical in all modes.

| Mode             | Reader                | Use it for                                                      |
| ---------------- | --------------------- | --------------------------------------------------------------- |
| `"js"` (default) | `getRowObjectsJS()`   | Application code: `Date`, `bigint`, `Uint8Array`, plain objects |
| `"json"`         | `getRowObjectsJson()` | Logging, HTTP responses, anything that must be JSON-safe        |
| `"raw"`          | `getRowObjects()`     | Exact values: `DECIMAL`, `UUID`, `BIT`, `INTERVAL` wrappers     |

```ts
const program = Effect.gen(function*() {
  const client = yield* DuckdbClient.make({
    filename: ":memory:",
    resultRepresentation: "json"
  })
  // read rows with the JSON-safe representation
})
```

### Type matrix

| DuckDB type                                   | `js`                          | `json`                                          | `raw`                    |
| --------------------------------------------- | ----------------------------- | ----------------------------------------------- | ------------------------ |
| `BOOLEAN`                                     | `boolean`                     | `boolean`                                       | `boolean`                |
| `TINYINT` / `SMALLINT` / `INTEGER`            | `number`                      | `number`                                        | `number`                 |
| `UTINYINT` / `USMALLINT` / `UINTEGER`         | `number`                      | `number`                                        | `number`                 |
| `BIGINT` / `HUGEINT` / `UBIGINT` / `UHUGEINT` | `bigint`                      | decimal string (`"42"`)                         | `bigint`                 |
| `FLOAT` / `DOUBLE`                            | `number`                      | `number`                                        | `number`                 |
| `DECIMAL(p, s)`                               | `number` (may lose precision) | exact decimal string (`"12.34"`)                | `DuckDBDecimalValue`     |
| `VARCHAR` / `JSON`                            | `string`                      | `string`                                        | `string`                 |
| `ENUM`                                        | `string`                      | `string`                                        | `string`                 |
| `BLOB`                                        | `Uint8Array`                  | `\x`-escaped string (`"\\x01\\x02"`), see below | `DuckDBBlobValue`        |
| `BIT`                                         | `Uint8Array`                  | bit string (`"101"`)                            | `DuckDBBitValue`         |
| `DATE`                                        | `Date` (UTC midnight)         | `YYYY-MM-DD`                                    | `DuckDBDateValue`        |
| `TIME`                                        | `bigint` microseconds         | `HH:MM:SS[.ffffff]`                             | `DuckDBTimeValue`        |
| `TIMESTAMP` / `TIMESTAMP_S` / `_MS` / `_NS`   | `Date`                        | `YYYY-MM-DD HH:MM:SS`                           | `DuckDBTimestampValue`   |
| `TIMESTAMPTZ`                                 | `Date`                        | local wall clock with offset                    | `DuckDBTimestampTZValue` |
| `INTERVAL`                                    | `{ months, days, micros }`    | same, with `micros` as a string                 | `DuckDBIntervalValue`    |
| `UUID`                                        | `string`                      | `string`                                        | `DuckDBUUIDValue`        |
| `ARRAY` / `LIST`                              | `Array`                       | `Array`                                         | `DuckDBListValue`        |
| `STRUCT`                                      | plain object (tuple → array)  | same                                            | `DuckDBStructValue`      |
| `MAP`                                         | `{ key, value }[]`            | `{ key, value }[]`                              | `DuckDBMapValue`         |
| `UNION`                                       | `{ tag, value }`              | `{ tag, value }`                                | `DuckDBUnionValue`       |
| `VARIANT`                                     | decoded scalar / container    | same                                            | `DuckDBVariantValue`     |
| untyped `NULL`                                | `null`                        | `null`                                          | `null`                   |

Notes that the table cannot show:

- `DECIMAL` in `js` mode is a `double`, so it is exact only up to about 15–17
  significant digits. `DECIMAL(38, 10)` values above that must be read as
  `json` (exact string) or `raw`, or decoded with a custom converter.
- `TIME` is microseconds since midnight as a `bigint`, not a `Date` or a
  string, in `js` mode.
- `TIMESTAMPTZ` in `json` mode is formatted in the process's local timezone
  with its offset. Compare instants, not strings, across machines.
- `TIMESTAMP` and `TIMESTAMPTZ` decode to a `Date`, which keeps milliseconds
  only. Microseconds and nanoseconds are truncated; use `raw`/`json` when they
  matter.
- `JSON` is the `VARCHAR` alias in DuckDB 2.0. This package does not
  `JSON.parse` it; do that in the application (or in a `Schema` transform).
- The `BLOB` JSON form uses backslash escapes (`\x01`) produced by DuckDB, not
  a base64 or byte-array encoding.
- `@effect/sql`'s `SqlClient.SafeIntegers` option is ignored. The Neo client
  always returns `BIGINT` / `HUGEINT` / `UBIGINT` / `UHUGEINT` as `bigint` in
  `js` and `raw`, and as an exact decimal string in `json`; there is no
  number-returning mode. `test/integration/TypeCodec.test.ts` pins
  `select 100::bigint` to `100n` even with `SafeIntegers` provided as `true`.

## Encoding rules

`DuckdbTypeCodec.encodeValue(value, type?)` is the public entry point. It
validates the value against the target type and returns a value the driver can
bind. `encodeValue(value)` without a type only accepts the shapes the driver
can infer.

| Target type                         | Accepted JavaScript                                                |
| ----------------------------------- | ------------------------------------------------------------------ |
| `BOOLEAN`                           | `boolean`                                                          |
| integer families                    | `number` or `bigint`, checked against the type's exact range       |
| `FLOAT` / `DOUBLE`                  | `number`                                                           |
| `DECIMAL(p, s)`                     | `number`, scaled `bigint`, or decimal `string` (`"12345.6789"`)    |
| `VARCHAR` / `JSON`                  | `string`, plus scalar `number` / `bigint` / `boolean` → `String`   |
| `ENUM`                              | one of the enum's member strings                                   |
| `BLOB`                              | `Uint8Array`                                                       |
| `BIT`                               | bit `string` (`"101"`) or `boolean[]`                              |
| `DATE`, `TIMESTAMP*`, `TIMESTAMPTZ` | `Date` (valid, non-`NaN`)                                          |
| `TIME`                              | `bigint` microseconds or `"HH:MM:SS[.ffffff]"`                     |
| `INTERVAL`                          | `{ months?, days?, micros? }`                                      |
| `UUID`                              | UUID string (validated)                                            |
| `ARRAY` / `LIST`                    | `Array`, encoded element-by-element with the element type          |
| `STRUCT`                            | plain object with every named entry (extra keys are ignored)       |
| `MAP`                               | `Map`, `[key, value][]`, or `{ key, value }[]`                     |
| `UNION`                             | `{ tag, value }`                                                   |
| `VARIANT`                           | a string, number, bigint or boolean scalar                         |
| any type                            | `null` / `undefined` → SQL `NULL`; a `DuckDB*Value` passes through |

Without a type, the following pass through to DuckDB's own inference:
`null`, `undefined`, `boolean`, `number`, `bigint`, `string`, and
already-converted `DuckDB*Value` wrappers. Everything else raises
`DuckdbCodecError` with reason `"MissingType"` and a message that asks for an
explicit column type or cast.

```ts
import * as Duckdb from "@duckdb/node-api"
import { DuckdbTypeCodec } from "@effect/sql-duckdb"

DuckdbTypeCodec.encodeValue("12345678901234.5678", Duckdb.DECIMAL(18, 4))
```

### Where the parameter type comes from

For a single statement with parameters, `DuckdbClient` extracts the statement
with the engine, prepares it once, reads `parameterType(i)` for every
placeholder, encodes each value against that type, binds and executes the same
prepared statement. The extraction and the prepare are both part of that one
parse/plan, so a parameterized query is not prepared twice.

This is what makes `Date`, arrays, objects and `Uint8Array` work at all; the
driver cannot infer them from the SQL.

- `insert into t (at) values (?)` → `at`'s type decides `DATE` vs `TIMESTAMP`.
- `where created_at = ?` → the column type decides.
- `select ? as x` → inference fails; scalars still bind, special values fail
  with `MissingType`.
- `select ?::date as d` → the cast supplies `DATE`; a `Date` binds.

Text the engine cannot extract as one statement (for example a script) keeps
the unprepared path. That path prepares separately only to read the parameter
types. When that prepare fails, the engine's own error is what a value that
needs the missing type reports, so bad SQL such as `SELEC ? AS d` with a `Date`
parameter is a `SqlSyntaxError`, not a `MissingType` codec error. Values the
driver can infer ignore the failed prepare and execution reports the engine
error itself.

## Duplicate column names

Row objects cannot hold the same key twice. DuckDB's rule, available from
`DuckDBResultReader.deduplicatedColumnNames()` and applied by the driver to
every result, is:

| Input columns | Keys             |
| ------------- | ---------------- |
| `a, a, a, b`  | `a, a:1, a:2, b` |
| `a, b`        | `a, b`           |

The first occurrence keeps its name; each later one gets `:<n>` starting at 1.
All three readers apply the same names, so `select 1 as a, 2 as a` yields
`{ a: 1, "a:1": 2 }` in `js`, `json` and `raw`. A column literally named
`a:1` can still collide with the generated name; that is DuckDB's own rule and
the package does not invent a second one. `@effect/sql-duckdb` does not
re-implement the rule; `test/integration/TypeCodec.test.ts` pins the driver's
`deduplicatedColumnNames()` output and the row keys all three readers produce.

## `SqlSchema` / `SqlModel`

`SqlSchema` and `SqlModel` see exactly the selected representation, because
they decode the rows the client returns.

- `"js"` (default): `BIGINT` / `HUGEINT` must be `Schema.BigInt`, `DATE` /
  `TIMESTAMP` are `Schema.Date`, `TIME` is `Schema.BigInt`, `DECIMAL` is
  `Schema.Number`. Untyped `NULL` decodes to `null`; use
  `Schema.NullOr(...)`.
- `"json"`: decode with the string schemas (`Schema.String`,
  `Schema.NumberFromString` for the text form, `Schema.DateTimeUtcFromString`
  or a custom format for timestamps).
- `"raw"`: the `DuckDB*Value` wrappers are not schema-friendly; prefer `js` or
  `json` for modeled results.

An untyped `NULL`, for example from `create table t as select null as x`,
reports the type `"NULL"` in `DESCRIBE`. It decodes to `null` in every mode and
only accepts `null` on the way back; give the column a real type with a
`CAST` when it needs to be written.

## Known limitations

- **`DECIMAL` precision in `js` mode.** The driver converts it to a `number`.
  Use `json`/`raw`, or encode exact decimals from strings.
- **`MAP` / `UNION` binding.** The Neo client's own docs list `MAP`/`UNION`
  bind and Appender support as incomplete. On 2.0.1 the prepared-parameter path
  this package uses does bind `DuckDBMapValue` / `DuckDBUnionValue` correctly,
  and `test/integration/TypeCodec.test.ts` pins that behavior. The Appender
  covers `MAP` (`test/integration/Appender.test.ts`); a `UNION` Appender column
  is not verified, so write one through a prepared statement instead.
- **`VARIANT` encoding is scalar-only.** Nested VARIANT containers decode, but
  encoding an object or array requires a scalar form; JSON text can be stored
  as a string.
- **`TIME` is microseconds.** It does not decode to a `Date` or string.
- **`TIMESTAMP` truncates to milliseconds** when decoded to a `Date`.
- **`TIME_TZ` / `GEOMETRY` / `BIGNUM` / `ANY`** have no high-level encoder.
  Bind their `DuckDB*Value` wrapper when available.
- **Untyped `NULL` is read-only.** Its `"NULL"` type is not a useful target;
  cast the column first.
- **No `JSON.parse`.** `JSON` stays a string.
