# DuckDB error classification

DuckDB 2.0.1 does not expose structured error fields through
`@duckdb/node-api`. A failure is a plain `Error` whose `errorType`, `code` and
`errno` are `undefined` and whose `Object.keys` are empty. The only reliable
signal is the message:

```text
<Category> Error: <detail>

LINE 1: <sql>
        ^^^^^
```

`@effect/sql-duckdb` parses that text once in its internal
`src/internal/errorMessage.ts`, keeps the original message on the cause, and
maps the category to a structured `SqlErrorReason`. `SqlError.isRetryable`
then delegates to the reason type, so callers do not have to branch on
strings.

The parser is internal on purpose: it follows the message format of one engine
version and is not part of the package's public API. The public error surface
is `SqlError` and `SqlErrorReason` from `effect/sql/SqlError`.

## Example

The program below runs a failing statement against a real database and reads
the retryability and message off the structured `SqlError`:

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"

export const program = Effect.scoped(
  Effect.gen(function*() {
    const sql = yield* DuckdbClient.make({ filename: ":memory:" }).pipe(Effect.provide(Reactivity.layer))

    // DuckDB reports `<Category> Error:` messages; the driver maps them to a
    // structured `SqlErrorReason` and sets `isRetryable` from the category.
    const recovered = yield* sql`select * from missing_table`.pipe(
      Effect.catchTag("SqlError", (error) =>
        Effect.succeed({
          retryable: error.isRetryable,
          message: error.message
        }))
    )

    return recovered
  })
)
```

## Category → reason → retryability

A duplicate key is reported as `UniqueViolation`, with the violated constraint
identifier in `reason.constraint`. DuckDB 2.0.1 does not include the constraint
name in the message it raises (`Duplicate key "id: 1" violates primary key
constraint.`), so `constraint` is `"unknown"`; the classifier uses a name if a
driver version starts adding a quoted identifier. Every other constraint kind
(`NOT NULL`, `CHECK`) stays `ConstraintError`.

| DuckDB category                                                             | Reason                | Retryable | Trigger used in the tests                    |
| --------------------------------------------------------------------------- | --------------------- | --------- | -------------------------------------------- |
| `Parser Error`                                                              | `SqlSyntaxError`      | no        | `SELEC 1`, `savepoint sp1`                   |
| `Binder Error`                                                              | `SqlSyntaxError`      | no        | unknown column in `range(1)`                 |
| `Catalog Error`                                                             | `SqlSyntaxError`      | no        | unknown table / function                     |
| `Constraint Error` (duplicate key)                                          | `UniqueViolation`     | no        | duplicate primary key                        |
| `Constraint Error` (`NOT NULL`, `CHECK`)                                    | `ConstraintError`     | no        | `NOT NULL`, `CHECK`                          |
| `Conversion Error`                                                          | `UnknownError`        | no        | `'abc'::integer`                             |
| `Invalid Input Error`                                                       | `UnknownError`        | no        | `select error('...')`, missing parameters    |
| `Invalid Input Error` (read-only write)                                     | `AuthorizationError`  | no        | `INSERT` against a read-only database        |
| `Invalid Input Error` (authentication)                                      | `AuthenticationError` | no        | wrong Quack token, missing Quack token       |
| `TransactionContext Error` (aborted, nested `BEGIN`, no active transaction) | `UnknownError`        | no        | error inside `BEGIN`, `BEGIN` inside `BEGIN` |
| `TransactionContext Error` (write conflict)                                 | `SerializationError`  | yes       | two transactions updating one row            |
| `TransactionContext Error` (duplicate key at `COMMIT`)                      | `UniqueViolation`     | no        | optimistic conflict that violates a key      |
| `Connection Error` (same file, different configuration)                     | `UnknownError`        | no        | second client for the file with other options        |
| `INTERRUPT Error`                                                           | `UnknownError`        | no        | `connection.interrupt()` during a query      |
| `Resource In Use Error`                                                     | `UnknownError`        | no        | undrained stream, attaching one file twice   |
| `IO Error`                                                                  | `ConnectionError`     | yes       | `COPY` into a missing directory              |
| `IO Error` (file lock)                                                      | `LockTimeoutError`    | yes       | another process holds the write lock         |
| `HTTP Error`                                                                | `ConnectionError`     | yes       | extension download (network, opt-in)         |
| `Out of Memory Error`                                                       | `UnknownError`        | no        | message-level contract only                  |
| `Permission Error`                                                          | `AuthorizationError`  | no        | message-level contract only                  |
| `Not Implemented Error`                                                     | `UnknownError`        | no        | message-level contract only                  |
| `Internal Error`                                                            | `UnknownError`        | no        | message-level contract only                  |
| anything else                                                               | `UnknownError`        | no        | message-level contract only                  |

`TransactionContext` is only retryable for the messages the conflict manager
emits - `Conflict on update!`, `Conflict on tuple deletion!` - and for a
catalog write-write conflict reported at commit. A detail that merely mentions
a conflicting dependency is not a write conflict and stays `UnknownError`.

The retryable set is exactly: connection/open failures, write conflicts
(`SerializationError`), file-lock conflicts (`LockTimeoutError`) and statement
timeouts (`StatementTimeoutError`). DuckDB 2.0.1 has no statement-timeout
category, so that reason is currently unreachable from this driver.

Syntax, binding, catalog, constraint and authorization failures are never
retryable, and neither are the categories that fall back to `UnknownError`.
`Out of Memory` is deliberately not marked retryable: retrying the same query
without changing the memory limit only repeats the failure.

### Categories without a dedicated reason

`SqlErrorReason` has no transaction-aborted or resource-exhaustion reason, so
those categories map to `UnknownError` and keep the engine's message. The
message is still actionable: an aborted transaction says `Current transaction
is aborted (please ROLLBACK)`, and an undrained stream says `drain or destroy
it before starting a new query`.

A category the classifier has never seen also degrades to `UnknownError`
instead of throwing: the raw message is preserved on the cause and the
category is kept in `cause.category`. `test/Errors.test.ts` pins that with a
synthetic `Frobnicator Error`.

### Upstream limitation

`@duckdb/node-api` 2.0.1 exposes no `errorType`, `code` or `errno`, so
classification has to parse `Error.message`. Until the driver adds structured
fields, this package deliberately does not guess at one and keeps the text
contract above. A future driver version with structured fields should replace
the parser in `src/internal/errorMessage.ts`; the public `SqlError` shape does
not have to change.

If you need to distinguish them, read the category from the cause:

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"

// The classified cause keeps the DuckDB category as a field. Its type is
// internal, so read the field structurally instead of importing it.
const categoryOf = (error: SqlError): string | undefined => {
  const cause = error.reason.cause
  if (typeof cause !== "object" || cause === null || !("category" in cause)) {
    return undefined
  }
  const category = (cause as { readonly category?: unknown }).category
  return typeof category === "string" ? category : undefined
}

const program = Effect.gen(function*() {
  const sql = yield* DuckdbClient.DuckdbClient
  return yield* sql`select * from missing_table`
}).pipe(
  Effect.catchTag("SqlError", (error) => Effect.logWarning(`duckdb category: ${categoryOf(error)}`, error.message))
)
```

## What the cause keeps

Every classified failure carries a tagged `DuckdbError` cause (declared in
`src/internal/classify.ts`; it is not exported) as `reason.cause`:

| Field        | Content                                                 |
| ------------ | ------------------------------------------------------- |
| `category`   | `Parser`, `TransactionContext`, `Resource In Use`, ...  |
| `detail`     | message body without the prefix and position block      |
| `rawMessage` | the exact `Error.message`, including `LINE n:` and SQL  |
| `location`   | `{ line, sql, caret }` when the engine attached a block |
| `original`   | the raw driver rejection, for stack traces              |

## Log safety

`SqlError.message` is assembled from the category, a redacted detail and a
truncated position snippet. String literals are replaced with `'?'` and the
whole summary is bounded to 240 characters, so a query value cannot leak into a
log line by accident. The unredacted text remains only on the cause, which is
not part of the default message.

## Tests

`test/Errors.test.ts` covers this document end to end: every category, the
parser, retryability, unknown-category preservation, redaction and truncation,
plus real in-memory and file-backed failures for the categories 2.0.1 can raise
portably, including `SAVEPOINT`, aborted transactions, write conflicts,
read-only writes, undrained streams and `interrupt()`. The parser and the
tagged cause are imported through their internal module paths, which keeps the
public surface limited to `SqlError` / `SqlErrorReason`.
