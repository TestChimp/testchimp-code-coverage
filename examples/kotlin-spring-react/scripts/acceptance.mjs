// End-to-end acceptance for the kotlin-spring-react example: runs the Playwright test against a Spring Boot (Kotlin) server under the JaCoCo agent,
// captures what the reporter and the CLI upload with a fake ingest, and checks it.
//
// Coverage reads git objects, and the repo root is the git top level, so the example is staged into a scratch git
// repository first (its own repo, as in a real project). Nothing outside the scratch directory is modified.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-kotlin-spring-react-'));
const ingestPort = process.env.FAKE_INGEST_PORT || '4399';
const logFile = path.join(stage, 'ingest-log.jsonl');
const keep = process.env.KEEP_STAGE === '1';

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', cwd: stage, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited with ${r.status}`);
}
function out(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: stage, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function stageExample() {
  const skip = new Set(['node_modules', 'web/dist', 'build', '.gradle', '.kotlin', 'tools', 'test-results', 'ingest-log.jsonl', '.testchimp/coverage', '.local-link']);
  fs.cpSync(here, stage, {
    recursive: true,
    filter: (src) => !skip.has(path.relative(here, src).split(path.sep).join('/')),
  });
  fs.symlinkSync(path.join(here, 'node_modules'), path.join(stage, 'node_modules'), 'dir');
  run('git', ['init', '-q', '-b', 'main']);
  run('git', ['-c', 'user.email=ci@example.com', '-c', 'user.name=ci', 'add', '-A']);
  run('git', ['-c', 'user.email=ci@example.com', '-c', 'user.name=ci', 'commit', '-q', '-m', 'example']);
}

// The JaCoCo agent is not downloaded by @testchimp/code-coverage (only the report CLI is), so fetch the pinned jar
// once into tools/ (git-ignored) and check its digest.
const AGENT_VERSION = '0.8.12';
const AGENT_SHA256 = '115e8e6e6593ca3a9892dfef695df4d487c706e59e71e64dc0ab95716ee02622';
function ensureAgent() {
  const jar = path.join(here, 'tools', `org.jacoco.agent-${AGENT_VERSION}-runtime.jar`);
  const digest = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  if (fs.existsSync(jar) && digest(jar) === AGENT_SHA256) return jar;
  fs.mkdirSync(path.dirname(jar), { recursive: true });
  const tmp = `${jar}.${process.pid}.tmp`;
  const url = `https://repo1.maven.org/maven2/org/jacoco/org.jacoco.agent/${AGENT_VERSION}/org.jacoco.agent-${AGENT_VERSION}-runtime.jar`;
  run('curl', ['-fsSL', '--retry', '5', '--retry-delay', '5', '-o', tmp, url]);
  if (digest(tmp) !== AGENT_SHA256) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`downloaded ${url} does not match the pinned sha256; refusing to run it`);
  }
  fs.renameSync(tmp, jar);
  return jar;
}

// Build the app once up front, retrying when Maven Central rate limits (HTTP 429). The Playwright web server then
// finds the build up to date.
function gradleBuild(extraArgs) {
  for (let attempt = 1; attempt <= 8; attempt++) {
    const r = spawnSync('./gradlew', ['--no-daemon', '--max-workers=1', ...extraArgs, 'bootJar'], { cwd: stage, encoding: 'utf8' });
    process.stdout.write(r.stdout ?? '');
    process.stderr.write(r.stderr ?? '');
    if (r.status === 0) return;
    if (!/\b429\b|Too Many Requests/i.test(`${r.stdout}${r.stderr}`) || attempt === 8) throw new Error(`gradle bootJar exited with ${r.status}`);
    const wait = 15 * attempt;
    console.error(`Maven Central answered 429; retrying in ${wait}s (attempt ${attempt} of 8)`);
    spawnSync('sleep', [String(wait)]);
  }
}

function readLog() {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

let ingest;
let failed = false;
try {
  stageExample();
  ingest = spawn(process.execPath, [path.join(here, 'scripts', 'fake-ingest.mjs'), ingestPort], {
    cwd: stage,
    env: { ...process.env, FAKE_INGEST_LOG: logFile },
    stdio: 'inherit',
  });
  await new Promise((r) => setTimeout(r, 500));

  const env = {
    ...process.env,
    TESTCHIMP_API_KEY: 'local',
    TESTCHIMP_PROJECT_ID: '00000000-0000-0000-0000-000000000000',
    TESTCHIMP_INGRESS_URL: `http://127.0.0.1:${ingestPort}`,
    TESTCHIMP_CODE_COVERAGE: '1',
    TESTCHIMP_RELEASE: 'v1',
    TC_JACOCO_AGENT: ensureAgent(),
  };
  gradleBuild((env.TC_GRADLE_ARGS ?? '').split(/\s+/).filter(Boolean));
  const head = out('git', ['rev-parse', 'HEAD']);
  // The change set: everything at head counts as changed in a first release.
  run('npx', ['testchimp', 'coverage', 'release-scan', '--release', 'v1', '--first-release', '--head-sha', head], { env });
  // The tests, against the instrumented server, with server evidence uploaded at the end.
  run('npm', ['run', 'e2e'], { env });

  const log = readLog();
  const changeSet = log
    .filter((e) => e.url.includes('ingest_release_code_change_set'))
    .flatMap((e) => e.body?.changed ?? []);
  const evidence = log
    .filter((e) => e.url.includes('ingest_code_function_evidence'))
    .flatMap((e) => e.body?.evidence ?? []);
  const serverEvidence = evidence.filter((u) => u.side === 'CODE_SIDE_SERVER');

  // Function ids are hashes; the change set carries the readable signature next to each.
  const idOf = (sig) => changeSet.find((c) => c.displaySignature === sig && c.componentName === 'api')?.functionId;

  // 1. The change set lists the cart handler, rendered by the Kotlin identity rules.
  const ADD = 'CartController.add(String,Int)';
  const addId = idOf(ADD);
  assert.ok(addId, `change set has ${ADD}; got ${changeSet.map((c) => c.displaySignature).join(', ')}`);

  // 2. SERVER evidence for add shows executed lines.
  const addEv = serverEvidence.find((u) => u.functionId === addId);
  assert.ok(addEv, 'SERVER evidence exists for CartController.add');
  assert.ok(addEv.coveredRelLines.length > 0, 'CartController.add has covered lines');

  // 3. The controller whose folder does not match its package (src/main/kotlin/web/, package com.acme.cart.api):
  //    JaCoCo reports com/acme/cart/api/SummaryController.kt, which only resolves through the package declaration.
  //    Dropped evidence would leave no entry here.
  const SUMMARY = 'SummaryController.summary()';
  const summary = changeSet.find((c) => c.displaySignature === SUMMARY && c.componentName === 'api');
  assert.ok(summary, `change set has ${SUMMARY}; got ${changeSet.map((c) => c.displaySignature).join(', ')}`);
  assert.equal(summary.path, 'src/main/kotlin/web/SummaryController.kt', 'the mismatched-folder controller is scanned from its real file');
  const summaryEv = serverEvidence.find((u) => u.functionId === summary.functionId);
  assert.ok(summaryEv, 'SERVER evidence exists for SummaryController.summary (resolved by package, not dropped)');
  assert.ok(summaryEv.coveredRelLines.length > 0, 'SummaryController.summary has covered lines');

  // The Java class (build/classes/java/main) has evidence too, so both class dirs reached the report.
  const priceId = idOf('PriceCalculator.lineCents(int)');
  assert.ok(priceId, 'change set has PriceCalculator.lineCents(int)');
  const priceEv = serverEvidence.find((u) => u.functionId === priceId);
  assert.ok(priceEv && priceEv.coveredRelLines.length > 0, 'the Java class has covered lines');

  // 4. The untouched refund is NOT_EXECUTED (evidence with executable lines, none covered), not NOT_REACHED (no evidence).
  const REFUND = 'CartController.refund(String)';
  const refundId = idOf(REFUND);
  assert.ok(refundId, `change set has ${REFUND}`);
  const refundEv = serverEvidence.find((u) => u.functionId === refundId);
  assert.ok(refundEv, 'SERVER evidence exists for refund (so it is NOT_EXECUTED, not NOT_REACHED)');
  assert.ok(refundEv.executableRelLines.length > 0, 'refund has executable lines');
  assert.equal(refundEv.coveredRelLines.length, 0, 'refund has no covered lines');

  // The collector itself must have reported OK.
  const close = log.filter((e) => e.url.includes('batch_close')).map((e) => e.body);
  const apiStatus = close.flatMap((b) => b?.collectors ?? []).find((c) => c.componentName === 'api')?.status;
  assert.equal(apiStatus, 'CODE_COLLECTOR_OK', 'jacoco-tcp collector closed OK');

  console.log('kotlin-spring-react acceptance passed: change set, CartController.add executed, SummaryController resolved from a mismatched folder, refund not executed.');
} catch (e) {
  failed = true;
  console.error(`kotlin-spring-react acceptance FAILED: ${e.message}`);
} finally {
  ingest?.kill();
  if (!keep && !failed) fs.rmSync(stage, { recursive: true, force: true });
  else console.error(`stage kept at ${stage}`);
}
process.exit(failed ? 1 : 0);
