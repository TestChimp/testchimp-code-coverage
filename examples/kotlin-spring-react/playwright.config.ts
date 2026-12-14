import { defineConfig } from '@playwright/test';

// The Spring Boot app runs with the JaCoCo agent in tcpserver mode. The collector reads and resets the agent's
// counters over this loopback port, once per test batch.
const JACOCO_PORT = 7779;
// scripts/acceptance.mjs downloads the pinned agent jar to tools/ and passes its path in TC_JACOCO_AGENT.
const agent = process.env.TC_JACOCO_AGENT || 'tools/org.jacoco.agent-0.8.14-runtime.jar';
// Extra Gradle flags, for example -Porg.gradle.java.installations.paths=<jdk 17 home> when JDK 17 is not the default.
const gradleArgs = process.env.TC_GRADLE_ARGS || '';

export default defineConfig({
  testDir: 'tests',
  // Playwright stops the webServer before the reporter ends; this reads server coverage while it is still up.
  globalTeardown: require.resolve('@testchimp/playwright/coverage-teardown'),
  reporter: [['list'], ['@testchimp/playwright/reporter', { verbose: false }]],
  use: { baseURL: 'http://127.0.0.1:4313' },
  webServer: {
    // bootJar writes build/classes/kotlin/main (Kotlin) and build/classes/java/main (the Java class), which
    // .testchimp/coverage.json lists as classesDirs. includes= keeps JaCoCo to the app's own packages.
    command:
      `./gradlew --no-daemon --max-workers=1 -q ${gradleArgs} bootJar && ` +
      `exec java -javaagent:${agent}=output=tcpserver,address=127.0.0.1,port=${JACOCO_PORT},includes=com.acme.* ` +
      `-jar build/libs/kotlin-spring-react-0.0.1.jar`,
    url: 'http://127.0.0.1:4313',
    reuseExistingServer: false,
    timeout: 600_000,
  },
});
