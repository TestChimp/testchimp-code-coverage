import { defineConfig } from '@playwright/test';

// The Go server is built with coverage instrumentation, and the TestChimp cover helper (imported by the server)
// listens on this loopback address. It reads and resets the server's counters per test batch.
const COVER_ADDR = '127.0.0.1:7777';

export default defineConfig({
  testDir: 'tests',
  // Playwright stops the webServer before the reporter ends; this reads server coverage while it is still up.
  globalTeardown: require.resolve('@testchimp/playwright/coverage-teardown'),
  reporter: [['list'], ['@testchimp/playwright/reporter', { verbose: false }]],
  use: { baseURL: 'http://127.0.0.1:4311' },
  webServer: {
    // -covermode=atomic is required for live mode (counters are reset between batches).
    // -coverpkg covers the whole module, so every package's functions are in the profile.
    command:
      'go build -cover -covermode=atomic -coverpkg=example.com/go-react/... -o bin/server ./server && ./bin/server',
    env: { TESTCHIMP_COVER_ADDR: COVER_ADDR },
    url: 'http://127.0.0.1:4311',
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
