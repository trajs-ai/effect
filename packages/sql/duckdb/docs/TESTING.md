# Testing `@effect/sql-duckdb`

This document is the contract for testing this package. It records what was
verified against official documentation on **2026-12-05**, what was adopted,
what was deliberately rejected, and the exact workflow the next implementation
task should follow.

The goal is not "some tests exist". It is that TRAJS-5, TRAJS-6 and TRAJS-8 can
open a new test file, write a failing case, and go red → green without building
any scaffolding first.

## Quick start

```sh
# whole package, once
pnpm --dir packages/sql/duckdb test

# red → green loop
pnpm --dir packages/sql/duckdb test:watch

# coverage report (text + html + json-summary, thresholds enforced)
pnpm --dir packages/sql/duckdb coverage

# throughput harness (never a CI gate)
pnpm --dir packages/sql/duckdb bench

# the same suite through the repository-wide project matrix
pnpm test:duckdb
```

No system DuckDB is required. `@duckdb/node-api` ships prebuilt native
bindings; `pnpm install` is the only setup step.

## Directory layout

```text
packages/sql/duckdb/
  src/                      # implementation
  test/
    Client.test.ts          # existing lifecycle tests
    unit/                   # (add here) pure logic: compiler, codecs, parsing
    integration/            # (add here) real in-memory / file databases
    fixtures/               # shared .sql scripts and golden inputs
    infrastructure/         # self-tests for fixtures and the templates
    utils/                  # fixtures and assertions; NOT collected as tests
      Database.ts           # makeMemoryDb / makeFileDb / withClient / rawConnection
      Assertions.ts         # rows, JS value types, compiled SQL, SqlError, streams
      Faults.ts             # real errors by category
      Quack.ts              # real Quack server on loopback, free port, extension check
      Sql.ts                # SQL log redaction
      Versions.ts           # DuckDB / Node API version pins
  typetest/                 # tstyche, checked by `pnpm test-types`
  examples/                 # complete programs embedded in README.md and docs/*.md
  benchmark/                # vitest bench, excluded from the test gate
  vitest.test.config.ts
  vitest.coverage.config.ts
  vitest.bench.config.ts
  docs/                     # topic documents; docs/README.md is the index
```

`test/utils/**` is excluded from Vitest collection by the root config
(`vitest.config.ts`, `exclude`), so helper modules never run as empty test
files. Their self-tests live in `test/infrastructure/` instead of beside them.

Layer choice:

| Layer          | Location              | Use for                                                        |
| -------------- | --------------------- | -------------------------------------------------------------- |
| unit           | `test/unit`           | compiler output, value conversion, message parsing, pure logic |
| integration    | `test/integration`    | anything that opens a database, connection or transaction      |
| fixtures       | `test/fixtures`       | shared SQL scripts and golden inputs referenced by tests       |
| infrastructure | `test/infrastructure` | tests of the fixtures/assertions themselves                    |
| type           | `typetest/*.tst.ts`   | public type-level guarantees, via tstyche                      |
| docs           | `test/docs`           | executable documentation examples, links, capability matrix, release gate |
| benchmark      | `benchmark`           | throughput and memory measurements, never correctness          |

## Version pins

`@duckdb/node-api` is pinned to the exact version in `package.json`, and
`test/infrastructure/Versions.test.ts` asserts both the declared version and the
engine version reported at runtime:

- DuckDB engine `2.0.1`
- `@duckdb/node-api` `2.0.1-r.1`

Update `test/utils/Versions.ts`, the dependency pin and the lockfile together.
A drift is a decision, not an incidental upgrade.

## Research findings

Every claim below is either linked to an official source (accessed 2026-12-05)
or marked as verified locally against 2.0.1.

### 1. How DuckDB itself tests

DuckDB runs a small suite on every commit and a larger suite on pull requests,
plus continuous fuzzing and SQLsmith-generated queries
([DuckDB Testing overview](https://duckdb.org/docs/2.0/dev/sqllogictest/overview.html)).

Plain SQL is tested with an extended SQLite `sqllogictest` format: one
self-contained `.test` file per case in `test/sql`, with `statement ok`,
`statement error`, and `query <column-letters>` expectations
([sqllogictest introduction](https://duckdb.org/docs/2.0/dev/sqllogictest/intro.html)).
Result verification is row-wise or value-wise, supports partial error-message
matching, regex expectations, result sorting and MD5 hashes for large outputs
([result verification](https://duckdb.org/docs/2.0/dev/sqllogictest/result_verification.html)).

Useful conventions to borrow, even without the runner:

- state the expected column count explicitly;
- match error messages by substring, never the entire formatted message;
- prefer deterministic ordering (`ORDER BY`) over `rowsort`;
- reserve hashes for deliberately large fixtures.

### 2. Node.js Neo client facts

The Node.js Neo client is `@duckdb/node-api` over `@duckdb/node-bindings`; the
current stable version is 2.0.1 and prebuilt binaries cover linux/macOS
(amd64/arm64) and Windows
([Node.js Neo overview](https://duckdb.org/docs/2.0/clients/node_neo/overview.html)).

Facts that shape the fixtures:

- `DuckDBInstance.create(':memory:')` gives an isolated in-memory database;
  a file path gives a persistent one. Multiple instances must not attach the
  same database file, so use `DuckDBInstance.fromCache(path)` per process.
- `prepare` is per statement; `run` can execute multiple statements but only
  the last result is returned. Parameters can be `$1` positional or `$name`
  named.
- `streamAndRead*` reads in chunks of 2048 rows.
- `getRowObjectsJS()` converts values to JS built-ins, while `getRowObjects()`
  keeps specialized objects (`DuckDBDecimalValue`, `DuckDBDateValue`, ...);
  `getRowObjectsJson()` produces lossless JSON.
- `deduplicatedColumnNames()` is required when a result has repeated names;
  plain row objects overwrite earlier columns.
- Appender and `COPY` are the bulk-load paths; the Appender is created per
  table/connection.

Verified locally on 2.0.1 with `getRowObjectsJS()`:

| DuckDB type      | JS value                  |
| ---------------- | ------------------------- |
| `BIGINT/HUGEINT` | `bigint`                  |
| `DECIMAL(5,2)`   | `number` (`1.50` → `1.5`) |
| `LIST`           | `Array`                   |
| `STRUCT`         | plain object              |
| `NULL`           | `null`                    |

The `DECIMAL` row is the reason TRAJS-6 must decide between `JS` and `Json`
representations rather than assuming losslessness.

### 3. CLI as an independent check

The DuckDB CLI is a single dependency-free binary that supports
non-interactive use (`duckdb :memory: "SELECT ..."`), `.mode` output formats,
`.read` scripts and `-c`. It is based on the SQLite shell
([Command Line Client](https://duckdb.org/docs/2.0/clients/cli/overview.html)).

Decision: the CLI is a **manual debugging aid only**. Tests must not depend on
it, because that would reintroduce the "install DuckDB first" requirement this
task removes. If a bug is suspected in our driver, reproducing the same SQL in
the CLI is a good way to tell driver from engine; that is documented in the PR
that fixes it, not encoded as a test dependency.

### 4. TPC-H / TPC-DS as data sources

`tpch` is a bundled extension: `CALL dbgen(sf = ...)` generates the schema and
data, `PRAGMA tpch(n)` runs a fixed query, and `tpch_answers()` exposes expected
results for scale factors 0.01, 0.1 and 1
([TPC-H extension](https://duckdb.org/docs/2.0/core_extensions/tpch.html)).

Decision:

- **Adopted for benchmarks only**, at `sf = 0.01` at most, because generation
  time and disk use otherwise dominate the measurement.
- **Not adopted for correctness now**: `PRAGMA tpch(n)` uses fixed bind
  parameters (the docs call this out as a limitation), so it cannot exercise
  our compiler or parameter binding. It would test DuckDB, not `@effect/sql-duckdb`.
- TPC-DS is not needed until there is a query-shape reason to prefer it.

### 5. Effect testing methodology (hard constraint)

Source of truth is this repository's `@effect/vitest` 4.2.0, documented in
`packages/vitest/README.md`, plus the public pages for
[`@effect/vitest`](https://effect.website/docs/v4/api/vitest) and
[TestClock](https://effect.website/docs/v4/testing/testclock).

What the current package actually exports, verified from
`packages/vitest/src/index.ts`:

- `it.effect` — scoped test with `TestClock`, `TestConsole` and a fresh `Scope`.
- `it.live` — scoped test with live services and a real clock.
- `it.layer` — shared layer, with `buildPerTest: true` for a fresh build per test.
- `it.prop` / `it.effect.prop` — property tests from Effect `Schema`/`Arbitrary`.

Rules that follow:

1. **No `Effect.scoped` around a test body.** `it.effect` / `it.live` already
   close the scope; yielding a fixture is enough. The only exception is a test
   that must observe a finalizer after the scope closes — see
   `test/infrastructure/Fixtures.test.ts`.
2. **Dependencies are provided by Layers.** Test doubles are services or
   layers; `vi.mock` is not used in this package's suite. (`packages/sql/clickhouse`
   uses `vi.mock` in its error-classification test; that is a legacy local
   choice, not the standard this package follows.)
3. **Time is advanced with `TestClock.adjust`.** No `setTimeout`/sleep to wait
   for scheduled work. The single exception is `Faults.interruptQuery`, which
   needs a real worker thread to interrupt and is documented as `it.live`-only.
4. **Resources are `Effect.acquireRelease`.** Connections, instances and temp
   directories are released by scope; the fixtures' self-tests assert that the
   temp directory is gone after the scope closes.
5. **Type tests stay in `typetest/*.tst.ts` with tstyche**, because that is what
   `tstyche.json` and `pnpm test-types` already run here.

### 6. Repository reality vs. the task description

Two mismatches were found and resolved in favor of the repository:

- **There is no `it.scoped` in `@effect/vitest` 4.2.0.** The scoped variant is
  `it.effect` (and `it.live` for live services). Templates in
  `test/infrastructure/Templates.test.ts` use `it.effect` for the
  resource-oriented case.
- **Synchronous `it.prop` cannot use layer-provided services**, because its
  callback cannot `yield`. For "shared layer + property test", use
  `it.effect.prop` inside `it.layer`. That is the combination demonstrated in
  the templates.

The root `vitest.config.ts` also matters operationally:

- `**/test/utils/**` and `**/benchmark/**` are excluded from test collection;
- `**/*.integration.test.{ts,tsx}` only runs when `EFFECT_INTEGRATION_TESTS=1`.
  For this package, integration files use a normal `.test.ts` name under
  `test/integration/`, because an in-memory DuckDB is not an external service
  and must run in the default gate.

### 7. General testing practice

- **Table-driven** cases are the default for compiler and type-matrix work:
  one array of inputs and expected outputs, one assertion loop, so a new case is
  one line. This mirrors DuckDB's `query I` column discipline.
- **Golden/snapshot tests** are appropriate for compiled SQL text, but
  `assertCompiled` compares an explicit `[sql, params]` pair instead of a
  free-form snapshot: bind order is part of the contract and a snapshot diff
  hides it.
- **Property tests** are appropriate where an invariant is cheaper than an
  example, such as "an integer parameter round-trips" or "compiling then
  executing never changes the value". They are not a replacement for targeted
  error cases.
- **Fault injection uses real failures.** Successful assertions about error
  classification are worthless if the fixture only constructs a fake message.
- **Resource leaks** are tested by asserting cleanup, not by hoping the process
  exits. `acquireRelease` plus a post-scope check is the pattern.
- **Concurrency/interruption** is tested with fibers and `it.live` only where
  the real driver is involved; `TestClock` covers time-based logic.
- **Benchmarks are not gates.** They run in their own config and are reported
  separately.

## Decisions: adopt / reject

| Question                        | Decision                                                                   |
| ------------------------------- | -------------------------------------------------------------------------- |
| Assist tooling for DuckDB tests | Vitest 5 + `@effect/vitest`, one runner for unit/integration/type-adjacent |
| Database for required tests     | In-memory by default; temp-file database for persistence/WAL/Lock cases    |
| System DuckDB / CLI             | Rejected as a dependency; manual debugging only                            |
| SQLLogicTest runner             | Rejected; conventions borrowed (see below)                                 |
| TPC-H / TPC-DS                  | Benchmark data source only, optional                                       |
| Mocks                           | Layers and test services; no `vi.mock` in this package                     |
| Time                            | `TestClock`; real time only for actual interruption races                  |
| Coverage                        | v8, package-scoped thresholds, html + json-summary report                  |
| Benchmarks                      | `vitest bench`, separate config, non-gating                                |
| CI                              | macOS arm64 + Linux x64, package project only, no external services        |

### SQLLogicTest: not adopted, conventions borrowed

The DuckDB `sqllogictest` runner is part of DuckDB's own C++ build (`unittest`
binary). It cannot observe the layers this package owns: client lifecycle,
connection pooling, Effect interruption, compiled `[sql, params]` pairs, or the
JS representation of results. Running it would require building or installing
DuckDB and would add a second test language for little coverage gain.

What is borrowed instead:

- one case per file under `test/` (already the Vitest convention);
- explicit expected column lists (`assertRowKeys`);
- partial error-message matching (`assertSqlError` + `messageIncludes`);
- deterministic ordering instead of result sorting;
- a fault catalogue separate from the assertions that consume it
  (`test/utils/Faults.ts`).

If the package later grows a dialect-compliance suite, an optional adapter that
feeds `.test`-style cases through `executeUnprepared` can be added then. It is
not worth the maintenance cost today.

## Fixtures and assertions

`test/utils/Database.ts`:

| Helper                                        | Result                                                        |
| --------------------------------------------- | ------------------------------------------------------------- |
| `memoryClient(options?)`                      | isolated `:memory:` client, closed by the current scope       |
| `memoryClientLayer(options?)`                 | layer form for `it.layer` suites                              |
| `tempDatabase()`                              | temp directory + `test.duckdb` path, deleted at scope end     |
| `fileClient(options?)`                        | `{ client, database }` for persistence cases                  |
| `withClient(f)`                               | scoped in-memory client for a callback                        |
| `withFileClient(f)`                           | scoped file client + database for a callback                  |
| `rawConnection(filename?)`                    | `@duckdb/node-api` connection for appenders/readers/interrupt |
| `withRawConnection(f)`                        | callback form of `rawConnection`                              |
| `quackServer(options?)`                       | real Quack server in-process, stopped at scope end            |
| `quackServer({ tls })`                        | HTTPS server; generates keys and reports the fingerprint      |
| `ensureQuack(connection)`                     | installs/loads the extension, fails loudly without network    |
| `rawInstance()` / `rawConnectionOn(instance)` | two connections on one instance, for `CONNECT` scoping        |

`test/utils/Assertions.ts`:

| Helper                             | Purpose                                                         |
| ---------------------------------- | --------------------------------------------------------------- |
| `assertRowKeys`                    | exact column list and order per row                             |
| `assertColumnTypes`                | JS representation per column (`bigint`, `array`, `object`, ...) |
| `assertRows`                       | full row-set comparison with a named message                    |
| `assertCompiled`                   | compiled SQL text and bind parameters                           |
| `assertSqlError`                   | `SqlError` reason tag, retryability, optional message substring |
| `sqlErrorCauseMessage`             | raw DuckDB cause message (where the `<Category> Error:` lives)  |
| `collectRows` / `assertStreamRows` | full stream consumption                                         |
| `jsTypeOf`                         | classifier used by `assertColumnTypes`                          |

`sanitizeSql` masks string literals and truncates for logs. TRAJS-14 committed
it red as a demonstration: the test failed on an assertion (not on a missing
module) while the function returned its input. TRAJS-8 moved the implementation
to `src/DuckdbError.ts` because classification needs it before a message
reaches a log line; `test/utils/Sql.ts` now re-exports it so fixtures and the
driver cannot drift.

## Fault matrix

`test/integration/Remote.test.ts` and `test/integration/RemoteTls.test.ts`
start a real Quack server through
`test/utils/Quack.ts`; the extension is downloaded once on first use, which is
the only network dependency in the suite. The remaining rows below are faults.

`test/utils/Faults.ts` triggers real errors on 2.0.1. Each row was verified
locally; the test iterates the whole table so a DuckDB upgrade that changes a
category fails loudly.

| Key                  | Expected prefix             | Trigger                                       |
| -------------------- | --------------------------- | --------------------------------------------- |
| `parser`             | `Parser Error:`             | `SELEC 1`                                     |
| `binder`             | `Binder Error:`             | unknown column in `FROM range(1)`             |
| `catalog`            | `Catalog Error:`            | unknown table                                 |
| `unique`             | `Constraint Error:`         | duplicate primary key                         |
| `notNull`            | `Constraint Error:`         | `NOT NULL` violation                          |
| `conversion`         | `Conversion Error:`         | `'abc'::integer`                              |
| `invalidInput`       | `Invalid Input Error:`      | `select error('...')`                         |
| `transactionContext` | `TransactionContext Error:` | `rollback` with no transaction                |
| `nestedTransaction`  | `TransactionContext Error:` | `begin` inside `begin`                        |
| `savepoint`          | `Parser Error:`             | `savepoint sp1` (not supported on 2.0)        |
| `resourceInUse`      | `Resource In Use Error:`    | attach the same file twice                    |
| `io`                 | `IO Error:`                 | `COPY` into a missing directory               |
| `networkFault`       | `HTTP Error:`               | extension download, **opt-in, needs network** |

Multi-connection and multi-statement failures live next to the table, because
they need more than one scoped resource or an ignored intermediate failure:

| Helper                      | Category             | Trigger                                      |
| --------------------------- | -------------------- | -------------------------------------------- |
| `captureAbortedTransaction` | `TransactionContext` | statement after an error aborted the txn     |
| `captureOpenResultError`    | `Resource In Use`    | undrained streaming result on one connection |
| `captureWriteConflict`      | `TransactionContext` | two connections updating the same row        |
| `interruptQuery`            | `INTERRUPT`          | `connection.interrupt()` on a heavy query    |

`interruptQuery` must run under `it.live` because the query runs on a real
worker thread. The read-only case is not a table row either: open the file with
`access_mode: "READ_ONLY"` after closing the writer; 2.0.1 reports the write as
`Invalid Input Error` and classification turns it into `AuthorizationError`.

Deliberately absent from the default set:

- **Out of Memory** — a memory limit still spills to disk, so there is no
  portable in-process trigger. The mapping is pinned by the unit contract.
- **Not Implemented / Internal** — no stable, portable trigger on 2.0.1; unit
  contract only.
- **Permission** — 2.0.1 does not emit a `Permission Error` for a read-only
  write. Classification must not invent the prefix; it reads the read-only
  detail instead.
- **Statement timeout** — 2.0.1 has no `statement_timeout` setting, so
  `StatementTimeoutError` is currently unreachable.

## CI, coverage, benchmark

`.github/workflows/duckdb.yml` is the gate for this line. The main `Check`
workflow only triggers on `main` and the v4 release branches, so without this
file PRs to `feat/duckdb` would have no CI at all.

- **Test matrix**: `macos-latest` (Apple silicon / arm64) and `ubuntu-latest`
  (x64), because the bindings are native and can fail per platform.
- **No external services**, no system DuckDB; dependencies are installed and
  cached by the shared `./.github/actions/setup` action, which also pins Node.
  `test/integration/ExternalDatabases.test.ts` skips unless
  `DUCKDB_POSTGRES_URL` / `DUCKDB_MYSQL_URL` are set (see
  `test/fixtures/external/docker-compose.yml`), so the gate never needs a
  container runtime.
- **Timeout**: 15 minutes per job. Package tests set `testTimeout: 15_000` and
  `retry: 0`; a hang is a defect, not a flaky test.
- **Coverage**: `pnpm --dir packages/sql/duckdb coverage`, uploaded as an
  artifact. Current baseline is statements 88.18%, branches 79.92%, functions
  91.91%, lines 88.95%; thresholds are 80/75/75/80. Raise them as behavior is
  added — do not lower them to make a change pass.
  `src/index.ts` is a generated barrel and is excluded.
- **Documentation gates**: `test/docs/Examples.test.ts` requires every marked
  `<!-- example: examples/<name>.ts -->` block in `README.md` and `docs/*.md` to
  be byte-equal to that file and runnable; `test/docs/Links.test.ts` checks that
  every relative documentation link resolves and is published;
  `test/docs/Capabilities.test.ts` requires every supported or partial row in
  `docs/CAPABILITIES.md` to cite an existing path and all
  sixteen §10 upgrade checks to be present; `test/docs/Release.test.ts` asserts
  every package registration point and the changeset.
- **No timing assertions in the correctness suite.** The Appender-versus-
  prepared-`INSERT` comparison is measured by the benchmark and judged from its
  numbers; the gate asserts counts and values only, so a slow or instrumented
  runner cannot turn it red.
- **Benchmark**: `pnpm --dir packages/sql/duckdb bench` runs with
  `continue-on-error: true`. It reports Appender, multi-row `INSERT` and
  `COPY TO` throughput, plus the parameterized read path in
  `benchmark/Read.bench.ts`; it is never a merge gate.

## TDD playbook

### Red → green → refactor

1. Choose the layer from the table above.
2. Write the smallest failing case in a `.test.ts` file. Use `it.effect` (or
   `it.layer` for a shared database) and the existing helpers.
3. Run `pnpm --dir packages/sql/duckdb test` and **capture the output**. The
   failure must be a failed assertion or an expected `SqlError` mismatch —
   never a syntax error, a missing import, or a broken fixture.
4. Implement the minimum. Do not weaken assertions, change fixture data or
   skip the case.
5. Re-run the same command. Then run `coverage` once before opening the PR.
6. Put the red output and the green output (or the CI run link) in the PR
   description, one per acceptance criterion.

### Which file first

| Work                            | First file                                                           | First command                          |
| ------------------------------- | -------------------------------------------------------------------- | -------------------------------------- |
| compiler / parameters (TRAJS-5) | `test/unit/Compiler.test.ts`                                         | `pnpm --dir packages/sql/duckdb test`  |
| type codec (TRAJS-6)            | `test/unit/TypeCodec.test.ts` + `test/integration/TypeCodec.test.ts` | same                                   |
| error classification (TRAJS-8)  | `test/integration/ErrorClassification.test.ts`                       | same                                   |
| execution / streaming (TRAJS-7) | `test/integration/Streaming.test.ts`                                 | same                                   |
| public type shape               | `typetest/DuckdbClient.tst.ts`                                       | `pnpm test-types`                      |
| throughput                      | `benchmark/Throughput.bench.ts`                                      | `pnpm --dir packages/sql/duckdb bench` |

### Example: first failing test per task

Compile (TRAJS-5):

```ts
import { DuckdbClient } from "@effect/sql-duckdb"
import { it } from "@effect/vitest"
import { Effect } from "effect"
import * as Statement from "effect/sql/Statement"
import { assertCompiled } from "../utils/index.ts"

const compiler = DuckdbClient.makeCompiler()
const sql = Statement.make(Effect.void as never, compiler, [], undefined)

it.effect("binds positional parameters in order", () =>
  Effect.sync(() => {
    assertCompiled(sql`select ${1} as a, ${"x"} as b`, ["select ? as a, ? as b", [1, "x"]])
  }))
```

Type codec (TRAJS-6):

```ts
import { it } from "@effect/vitest"
import { Effect } from "effect"
import { assertColumnTypes, withClient } from "../utils/index.ts"

it.effect("keeps BIGINT as bigint and LIST as an array", () =>
  withClient((client) =>
    Effect.gen(function*() {
      const rows = yield* client`select 1::bigint as big, [1, 2] as list`
      assertColumnTypes(rows as ReadonlyArray<Record<string, unknown>>, {
        big: "bigint",
        list: "array"
      })
    })
  ))
```

Error classification (TRAJS-8):

```ts
import { it } from "@effect/vitest"
import { Effect } from "effect"
import { assertSqlError, captureFault, faults, withFileClient } from "../utils/index.ts"

it.effect("classifies a duplicate key as a constraint failure", () =>
  withFileClient((client, database) =>
    Effect.gen(function*() {
      const error = yield* captureFault(client, faults.unique, database)
      assertSqlError(error, { reason: "ConstraintError", retryable: false })
    })
  ))
```

TRAJS-8 made this green. The full category table and the reason shape are in
`docs/ERRORS.md`; `DuckdbError.parseMessage` and `DuckdbError.classifyError` are the
two entry points to test against.

## Templates

`test/infrastructure/Templates.test.ts` contains three copyable shapes:

1. `it.effect` unit case — no database, compile-only.
2. `it.effect` scoped resource — `fileClient()` yielded directly, cleanup by scope.
3. `it.layer(memoryClientLayer())` plus `it.effect.prop` — shared database with
   generated input.

All three pass with the current implementation and are type-checked by
`tsconfig.tests.json`.

## Known gaps

- PostgreSQL and MySQL are opt-in: the tests run only with
  `DUCKDB_POSTGRES_URL` / `DUCKDB_MYSQL_URL`. Everything else is embedded; TPC-H
  at `sf = 0.01` remains the optional large-data path for benchmarks.
- No automatic retry: deliberate. If a test is flaky, fix the race instead of
  adding retries.
- `test/utils/Faults.ts` does not cover Out of Memory, Not Implemented or
  Internal errors; the reasons and blockers are listed in the fault matrix, and
  the message-level mapping is pinned by `test/unit/ErrorClassification.test.ts`.
- `StatementTimeoutError` cannot be reached from 2.0.1 because the engine has
  no statement timeout setting. Revisit when DuckDB adds one.
