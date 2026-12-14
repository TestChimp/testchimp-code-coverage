# Kotlin + Spring Boot + React example

A tiny cart app with a Playwright test, wired for TestChimp change coverage of a Kotlin server (Spring Boot, Gradle) running under the JaCoCo agent.

- `web/src/main.tsx`: React UI. `AdminPanel` and `requestRefund` are never reached by the test.
- `src/main/kotlin/com/acme/cart/`: `CartController.add(String,Int)` runs in the test. `CartController.refund(String)` is never called, so its evidence has executable lines and no covered lines (NOT_EXECUTED).
- `src/main/java/com/acme/cart/PriceCalculator.java`: the module's one Java class. It makes this a mixed module, so Gradle writes classes to both `build/classes/kotlin/main` and `build/classes/java/main`.
- `src/main/kotlin/web/SummaryController.kt`: sits in a folder that does not match its package (`package com.acme.cart.api`). Kotlin allows that, and JaCoCo reports it as `com/acme/cart/api/SummaryController.kt`, which no folder on disk matches. The collector resolves it by reading the `package` line of the files with that base name, so its evidence is not dropped.
- `.testchimp/coverage.json`: the `web` component (browser, served source maps) and the `api` component (`jacoco-tcp` on `127.0.0.1:7779`, `classesDirs` for both class folders, `sourceRoots` for both `src/main/kotlin` and `src/main/java`). The component sets no `language`: every file is detected by its extension, so one component covers `.kt` and `.java`.
- `playwright.config.ts`: builds the jar with the wrapper, starts it with `-javaagent:...=output=tcpserver,address=127.0.0.1,port=7779,includes=com.acme.*`, and adds `globalTeardown` so server coverage is read before Playwright stops it.

Ports: the app listens on 4313, the JaCoCo agent on 7779. The other examples use 4311 and 7777 (Go) and 4312 and 7778 (Rust).

## Run the acceptance test

`npm test` stages the example into a scratch git repository (coverage reads git objects, and the repo root is the git top level), starts `scripts/fake-ingest.mjs`, downloads the JaCoCo agent 0.8.12 into `tools/` (git-ignored, sha256 checked), builds the jar (retrying when Maven Central answers 429), then:

1. runs `testchimp coverage release-scan --first-release`, and
2. runs the Playwright test against the app running under the agent.

It then checks the captured uploads:

- the change set lists `CartController.add(String,Int)` and `SummaryController.summary()`, the latter from `src/main/kotlin/web/SummaryController.kt`;
- SERVER evidence for `CartController.add(String,Int)`, for `SummaryController.summary()` and for the Java `PriceCalculator.lineCents(int)` has covered lines;
- SERVER evidence for the untouched `CartController.refund(String)` has executable lines and zero covered lines;
- the `api` collector closes `CODE_COLLECTOR_OK`.

Set `KEEP_STAGE=1` to keep the scratch directory and the `ingest-log.jsonl` it captured. Set `TC_GRADLE_ARGS` for extra Gradle flags, for example `-Porg.gradle.java.installations.paths=/usr/lib/jvm/java-17-openjdk-amd64` when JDK 17 is not your default JDK.

Needs Node 20 or later and JDK 17. The report CLI (JaCoCo 0.8.14) is downloaded by `@testchimp/code-coverage` into `~/.testchimp/tools` and checked against a pinned digest.

## Run it before the packages are published

The Kotlin support is not released yet, so use local builds. You need sibling checkouts of `testchimp-code-coverage` (this repo), `playwright-testchimp-reporter` and `testchimp-mcp-client`.

```bash
cd examples/kotlin-spring-react
scripts/local-link.sh              # builds and packs the three npm packages, one after the other, and installs them
npx playwright install chromium    # once
npm test
```

`scripts/local-link.sh` installs the tarballs with `--no-save`, so `package.json` is unchanged. Override checkout locations with `TC_CODE_COVERAGE_DIR`, `TC_PLAYWRIGHT_DIR` and `TC_CLI_DIR`. Tarballs go to `.local-link/`, which is not committed.

## Run it with the published packages

Once the packages are released, `npm install && npm test` is enough. This is what the CI job `example-kotlin` does.

## Try it against your own project

```bash
TESTCHIMP_API_KEY=... TESTCHIMP_PROJECT_ID=... TESTCHIMP_CODE_COVERAGE=1 TESTCHIMP_RELEASE=v1 npm run e2e
```

Point `TESTCHIMP_INGRESS_URL=http://127.0.0.1:4399` at `node scripts/fake-ingest.mjs 4399` to see what gets uploaded without an account. `npm run e2e` needs the agent jar at `tools/org.jacoco.agent-0.8.12-runtime.jar` (or `TC_JACOCO_AGENT`).
