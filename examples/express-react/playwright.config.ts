import { defineConfig } from '@playwright/test';

// The collector attaches to this Node inspector port; it is reachable on loopback only.
const INSPECT_PORT = 9339;

export default defineConfig({
  testDir: 'tests',
  // Playwright stops the webServer before the reporter ends; this reads server coverage while it is still up.
  globalTeardown: require.resolve('@testchimp/playwright/coverage-teardown'),
  reporter: [['list'], ['@testchimp/playwright/reporter', { verbose: false }]],
  use: { baseURL: 'http://127.0.0.1:4310' },
  webServer: {
    command: `node --inspect=127.0.0.1:${INSPECT_PORT} server/index.js`,
    url: 'http://127.0.0.1:4310',
    reuseExistingServer: false,
  },
});
