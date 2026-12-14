# Go + React example

A tiny cart app with a Playwright test, wired for TestChimp change coverage of a Go server.

- `web/src/main.tsx`: React UI. `AdminPanel` and `requestRefund` are never reached by the test.
- `server/main.go`, `server/cart.go`: a `net/http` server (standard library only). `handleCart` and `Cart.Add` run in the test. `handleRefund` is never called, so its evidence has executable lines and no covered lines (NOT_EXECUTED).
- `.testchimp/coverage.json`: the `web` component (browser, served source maps) and the `api` component (`go-cover`, live mode, helper on `127.0.0.1:7777`).
- `playwright.config.ts`: builds the server with `go build -cover -covermode=atomic -coverpkg=example.com/go-react/...`, starts it with `TESTCHIMP_COVER_ADDR=127.0.0.1:7777`, and adds `globalTeardown` so server coverage is read before Playwright stops it.
- The server gets its live coverage endpoints from one blank import, `github.com/TestChimp/testchimp-go-cover/autostart`. It does nothing unless `TESTCHIMP_COVER_ADDR` is set.

## Run the acceptance test

`npm test` stages the example into a scratch git repository (coverage reads git objects, and the repo root is the git top level), starts `scripts/fake-ingest.mjs`, then:

1. runs `testchimp coverage release-scan --first-release`, and
2. runs the Playwright test against the instrumented server.

It then checks the captured uploads:

- the change set lists `Cart.Add(context.Context,string)` and `handleCart(http.ResponseWriter,*http.Request)`;
- SERVER evidence for `handleCart` has covered lines;
- SERVER evidence for the untouched `handleRefund` has executable lines and zero covered lines.

Set `KEEP_STAGE=1` to keep the scratch directory and the `ingest-log.jsonl` it captured.

## Run it before the packages are published

The Go support is not released yet, so use local builds. You need sibling checkouts of `testchimp-code-coverage` (this repo), `playwright-testchimp-reporter`, `testchimp-mcp-client` and `testchimp-go-cover`, plus Node 20 or later and Go 1.20 or later.

```bash
cd examples/go-react
scripts/local-link.sh              # builds and packs the three npm packages, installs them, writes go.work
npx playwright install chromium    # once
npm test
```

`scripts/local-link.sh` installs the tarballs with `--no-save` (so `package.json` is unchanged) and writes a git-ignored `go.work` that points at your local `testchimp-go-cover`. `go.mod` keeps the published-version `require`, so a normal build is not affected. Override checkout locations with `TC_CODE_COVERAGE_DIR`, `TC_PLAYWRIGHT_DIR`, `TC_CLI_DIR` and `TC_GO_COVER_DIR`. Tarballs go to `.local-link/`; neither it nor `go.work` is committed.

## Run it with the published packages

Once the packages are released, `npm install && npm test` is enough. With no `go.work`, `npm test` runs `go mod tidy` in the scratch repo to fetch the helper from the Go module proxy. This is what the CI job `example-go` does.

## Try it against your own project

```bash
TESTCHIMP_API_KEY=... TESTCHIMP_PROJECT_ID=... TESTCHIMP_CODE_COVERAGE=1 TESTCHIMP_RELEASE=v1 npm run e2e
```

Point `TESTCHIMP_INGRESS_URL=http://127.0.0.1:4399` at `node scripts/fake-ingest.mjs 4399` to see what gets uploaded without an account.
