# @testchimp/code-coverage

Client-side engine behind TestChimp's **Change coverage** lens: for a release, which functions changed, and which of those changes were exercised by your end-to-end tests.

This package does the source-code work (parsing, function identity, change sets) so the TestChimp service never needs your source. It is used by the TestChimp CLI and the Playwright reporter; you can also run it directly.

## What it does

- Finds functions in **TypeScript / TSX / JavaScript (React, Next.js, Node, Angular), Java, Python and C#** using tree-sitter.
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

Tests, `node_modules`, build output and `.d.ts` files are excluded by default.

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
