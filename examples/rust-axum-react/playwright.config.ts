import { defineConfig } from '@playwright/test';

// The Rust server is built instrumented (cargo llvm-cov show-env), and the TestChimp cover helper (called from
// main) listens on this loopback address. It reads and resets the server's counters per test batch.
const COVER_ADDR = '127.0.0.1:7778';

export default defineConfig({
  testDir: 'tests',
  // Playwright stops the webServer before the reporter ends; this reads server coverage while it is still up.
  globalTeardown: require.resolve('@testchimp/playwright/coverage-teardown'),
  reporter: [['list'], ['@testchimp/playwright/reporter', { verbose: false }]],
  use: { baseURL: 'http://127.0.0.1:4312' },
  webServer: {
    // show-env sets -C instrument-coverage for the workspace crate only (dependencies stay uninstrumented, so the
    // profile is small) and builds into target/. -j2 keeps memory use low.
    command:
      'bash -c \'source <(cargo llvm-cov show-env --sh) && cargo build -j2 && exec ./target/debug/rust-axum-react\'',
    env: { TESTCHIMP_COVER_ADDR: COVER_ADDR },
    url: 'http://127.0.0.1:4312',
    reuseExistingServer: false,
    timeout: 600_000,
  },
});
