# Rust (Axum) + React example

A tiny cart app with a Playwright test, wired for TestChimp change coverage of a Rust server.

- `web/src/main.tsx`: React UI. `AdminPanel` and `requestRefund` are never reached by the test.
- `src/main.rs`, `src/cart.rs`: an Axum server. `add_to_cart` and `Cart::add` run in the test. `refund` is never called, so its evidence has executable lines and no covered lines (NOT_EXECUTED).
- `.testchimp/coverage.json`: the `web` component (browser, served source maps) and the `api` component (`rust-llvm-cov`, live mode, helper on `127.0.0.1:7778`, instrumented binary at `target/debug/rust-axum-react`).
- `playwright.config.ts`: builds the server under `cargo llvm-cov show-env` (so the workspace crate is built with `-C instrument-coverage`), starts it with `TESTCHIMP_COVER_ADDR=127.0.0.1:7778`, and adds `globalTeardown` so server coverage is read before Playwright stops it.
- `main` calls `testchimp_cover::serve_from_env()` once. It does nothing unless `TESTCHIMP_COVER_ADDR` is set.
- The server also shuts down gracefully on SIGTERM. Live mode does not need that, but deferred mode does: a Rust server writes its profile only when it exits normally.

## Run the acceptance test

`npm test` stages the example into a scratch git repository (coverage reads git objects, and the repo root is the git top level), starts `scripts/fake-ingest.mjs`, then:

1. runs `testchimp coverage release-scan --first-release`, and
2. runs the Playwright test against the instrumented server.

It then checks the captured uploads:

- the change set lists `add_to_cart(State,Json)` and `Cart.add(&self,String)`;
- SERVER evidence for `add_to_cart` has covered lines;
- SERVER evidence for the untouched `refund()` has executable lines and zero covered lines;
- the `api` collector closed `CODE_COLLECTOR_OK`.

The scratch repository shares this directory's `target/` through a symlink, so dependencies compile once. Set `KEEP_STAGE=1` to keep the scratch directory and the `ingest-log.jsonl` it captured.

## Run it before the packages are published

The Rust support is not released yet, so use local builds. You need sibling checkouts of `testchimp-code-coverage` (this repo), `playwright-testchimp-reporter`, `testchimp-mcp-client` and `testchimp-rust-cover`, plus Node 20 or later, stable Rust, the `llvm-tools-preview` component and `cargo-llvm-cov`.

```bash
rustup component add llvm-tools-preview
cargo install cargo-llvm-cov --locked
cd examples/rust-axum-react
scripts/local-link.sh              # builds and packs the three npm packages, installs them, writes .cargo/config.toml
npx playwright install chromium    # once
npm test
```

`scripts/local-link.sh` installs the tarballs with `--no-save` (so `package.json` is unchanged) and writes a git-ignored `.cargo/config.toml` with a `[patch.crates-io]` entry that points at your local `testchimp-rust-cover`. `Cargo.toml` keeps the published-version dependency (`testchimp-cover = "=0.1.0"`), so a normal build is not affected. Override checkout locations with `TC_CODE_COVERAGE_DIR`, `TC_PLAYWRIGHT_DIR`, `TC_CLI_DIR` and `TC_RUST_COVER_DIR`. Tarballs go to `.local-link/`; neither it nor `.cargo/` is committed.

`Cargo.lock` is committed because this is an application. It was generated with the local patch, so its `testchimp-cover` entry has no `source` or `checksum` yet. After the crate is published, the first normal `cargo build` fills them in (do not use `--locked` until then).

## Run it with the published packages

Once the packages are released, `npm install && npm test` is enough. With no `.cargo/config.toml`, cargo fetches `testchimp-cover` from crates.io. The CI job `example-rust` does this. It stays red until `@testchimp/code-coverage` 0.4.0, `@testchimp/playwright` 0.8.0, `@testchimp/cli` 2.5.0 and `testchimp-cover` 0.1.0 are released.

## Try it against your own project

```bash
TESTCHIMP_API_KEY=... TESTCHIMP_PROJECT_ID=... TESTCHIMP_CODE_COVERAGE=1 TESTCHIMP_RELEASE=v1 npm run e2e
```

Point `TESTCHIMP_INGRESS_URL=http://127.0.0.1:4399` at `node scripts/fake-ingest.mjs 4399` to see what gets uploaded without an account.
