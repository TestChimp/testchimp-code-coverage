# Express + React example

A tiny cart app with Playwright tests, wired for TestChimp change coverage.

- `web/src/main.tsx`: React UI. `AdminPanel` and `exportReport` are never reached by the tests.
- `server/index.js`: Express API. `/api/coupon` and `applyCoupon` are never called by the tests.
- `.testchimp/coverage.json`: the `web` component (browser, served source maps) and the `api` component (Node inspector on 127.0.0.1:9339).
- `playwright.config.ts`: starts the server with `--inspect`, and adds `globalTeardown` so server coverage is read before Playwright stops it.

```bash
npm install && npm run build
TESTCHIMP_API_KEY=... TESTCHIMP_PROJECT_ID=... TESTCHIMP_CODE_COVERAGE=1 TESTCHIMP_RELEASE=v1 npx playwright test
```

`scripts/fake-ingest.mjs` is a local stand-in for the TestChimp ingest endpoints, useful to see what gets uploaded (set `TESTCHIMP_INGRESS_URL=http://127.0.0.1:4399`).
