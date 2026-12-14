# @testchimp/code-coverage

Client-side engine behind TestChimp's **Change coverage** lens: for a release, which functions changed, and which of those changes were exercised by your end-to-end tests.

This package does the source-code work (parsing, function identity, change sets) so the TestChimp service never needs your source. It is used by the TestChimp CLI and the Playwright reporter; you can also run it directly.

## What it does

- Finds functions in **TypeScript / TSX / JavaScript (React, Next.js, Node, Angular), Java, Python, C#, Go, Rust and Kotlin** using tree-sitter.
- Gives each function a stable `functionId` (path + normalised signature) and a `bodyHash` (normalised token stream, so formatting, comments and trailing commas do not count as changes).
- Computes the **release change set** between two git commits, reading git objects only (never the working tree): `NEW`, `MODIFIED`, `MOVED`, `SIGNATURE_CHANGED`, plus deleted functions. With no prior release, every function is `NEW`.
- Caches scans per blob SHA in `~/.testchimp/cache/code-inventory/` (override with `TESTCHIMP_CODE_COVERAGE_CACHE`).

Closures, lambdas and hooks roll into their enclosing function. Class and module initialisers appear as `<class-init>` and `<module>` units.

## Configuration

`.testchimp/coverage.json` declares components and where their source lives:

```json
{
  "schemaVersion": 1,
  "components": [
    { "name": "web", "language": "typescript", "sourceRoots": ["apps/web"],
      "collectors": [{ "type": "browser" }] },
    { "name": "orders", "language": "java", "sourceRoots": ["services/orders/src/main/java"],
      "collectors": [{ "type": "jacoco-tcp", "endpoint": "127.0.0.1:6300", "classesDir": "build/classes" }] }
  ]
}
```

Tests, `node_modules`, build output and `.d.ts` files are excluded by default. For Go, `*_test.go`, `vendor/`, `testdata/` and generated files (`// Code generated ... DO NOT EDIT.`) are excluded too. For Rust, `target/`, `benches/`, `examples/`, `build.rs`, `#[cfg(test)]` modules and `#[test]` functions are excluded too; functions defined by `macro_rules!` are not scanned. For Kotlin, `.kts` scripts (such as `build.gradle.kts`) are not scanned, and syntax the parser does not know (`when` guards, context parameters, `$$` strings) logs a warning and skips the rest of that file.

A Go component uses the `go-cover` collector. Live mode reads a running server through the [`testchimp-go-cover`](https://github.com/TestChimp/testchimp-go-cover) helper, and needs the server built with `go build -cover -covermode=atomic -coverpkg=<module>/...`:

```json
{ "name": "api", "language": "go", "sourceRoots": ["server"],
  "collectors": [{ "type": "go-cover", "mode": "live", "endpoint": "127.0.0.1:7777" }] }
```

Live mode zeroes counters on reset, so `init()` and startup code do not show as covered. Deferred mode (`"mode": "deferred"` with `coverDir`) needs no helper but the server must exit cleanly. See the [Go collector docs](https://testchimp.io/docs/coverage/code-coverage/collectors/#go).

A Rust component uses the `rust-llvm-cov` collector. Live mode reads a running server through the [`testchimp-cover`](https://crates.io/crates/testchimp-cover) helper crate, and needs the server built with `-C instrument-coverage` (for example after `cargo llvm-cov show-env`). The collector also needs the instrumented binary:

```json
{ "name": "api", "language": "rust", "sourceRoots": ["server"],
  "collectors": [{ "type": "rust-llvm-cov", "mode": "live", "endpoint": "127.0.0.1:7777", "binary": "target/debug/api" }] }
```

Live mode zeroes counters on reset, so startup code does not show as covered. Deferred mode (`"mode": "deferred"` with `profileDir`) needs no helper but the server must exit cleanly. The `llvm-profdata` and `llvm-cov` tools must come from the toolchain that built the binary (`rustup component add llvm-tools-preview`). See the [Rust collector docs](https://testchimp.io/docs/coverage/code-coverage/collectors/#rust).

A Kotlin component uses the existing `jacoco-tcp` collector with the same JaCoCo agent as Java. List both source folders, and give the collector every class folder of a mixed Kotlin and Java module with `classesDirs`:

```json
{ "name": "orders", "language": "kotlin",
  "sourceRoots": ["services/orders/src/main/kotlin", "services/orders/src/main/java"],
  "collectors": [{ "type": "jacoco-tcp", "endpoint": "127.0.0.1:6300",
    "classesDirs": ["services/orders/build/classes/kotlin/main", "services/orders/build/classes/java/main"] }] }
```

A `classesDirs` entry that does not exist is skipped, so a Kotlin-only module works. See the [Kotlin collector docs](https://testchimp.io/docs/coverage/code-coverage/collectors/#kotlin).

## CLI (debugging)

```bash
npx testchimp-code-coverage scan-file path/to/File.java
npx testchimp-code-coverage inventory --ref HEAD
npx testchimp-code-coverage changeset --head HEAD --prior <sha>
```

## Library

```ts
import { GitRepo, computeChangeSet } from '@testchimp/code-coverage';

const cs = await computeChangeSet({
  repo: new GitRepo(process.cwd()),
  headSha, priorSha, components,
});
```

## Development

```bash
npm install
npm test        # builds, then runs node --test
```

Grammar WASM files are copied from the grammar packages into `./grammars` by `npm run grammars` (part of `build`).

## Licence

MIT. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
