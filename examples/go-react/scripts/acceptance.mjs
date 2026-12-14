// End-to-end acceptance for the go-react example: runs the Playwright test against an instrumented Go server,
// captures what the reporter and the CLI upload with a fake ingest, and checks it.
//
// Coverage reads git objects, and the repo root is the git top level, so the example is staged into a scratch git
// repository first (its own repo, as in a real project). Nothing outside the scratch directory is modified.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-go-react-'));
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
  const skip = new Set(['node_modules', 'web/dist', 'bin', 'test-results', 'ingest-log.jsonl', '.testchimp/coverage', '.local-link', 'go.work.sum']);
  fs.cpSync(here, stage, {
    recursive: true,
    filter: (src) => !skip.has(path.relative(here, src).split(path.sep).join('/')),
  });
  fs.symlinkSync(path.join(here, 'node_modules'), path.join(stage, 'node_modules'), 'dir');
  const hasWorkspace = fs.existsSync(path.join(stage, 'go.work'));
  if (!hasWorkspace) run('go', ['mod', 'tidy']); // published-package flow: resolves testchimp-go-cover from the module proxy
  run('git', ['init', '-q', '-b', 'main']);
  run('git', ['-c', 'user.email=ci@example.com', '-c', 'user.name=ci', 'add', '-A']);
  run('git', ['-c', 'user.email=ci@example.com', '-c', 'user.name=ci', 'commit', '-q', '-m', 'example']);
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
  };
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

  // 1. The change set lists the two functions.
  const addId = idOf('Cart.Add(context.Context,string)');
  const cartId = idOf('handleCart(http.ResponseWriter,*http.Request)');
  assert.ok(addId, `change set has Cart.Add(context.Context,string); got ${changeSet.map((c) => c.displaySignature).join(', ')}`);
  assert.ok(cartId, 'change set has handleCart(http.ResponseWriter,*http.Request)');

  // 2. SERVER evidence for handleCart shows executed lines.
  const cartEv = serverEvidence.find((u) => u.functionId === cartId);
  assert.ok(cartEv, 'SERVER evidence exists for handleCart');
  assert.ok(cartEv.coveredRelLines.length > 0, 'handleCart has covered lines');

  // 3. The untouched handleRefund is NOT_EXECUTED (evidence with executable lines, none covered), not NOT_REACHED (no evidence).
  const refundId = idOf('handleRefund(http.ResponseWriter,*http.Request)');
  assert.ok(refundId, 'change set has handleRefund');
  const refundEv = serverEvidence.find((u) => u.functionId === refundId);
  assert.ok(refundEv, 'SERVER evidence exists for handleRefund (so it is NOT_EXECUTED, not NOT_REACHED)');
  assert.ok(refundEv.executableRelLines.length > 0, 'handleRefund has executable lines');
  assert.equal(refundEv.coveredRelLines.length, 0, 'handleRefund has no covered lines');

  // The collector itself must have reported OK.
  const close = log.filter((e) => e.url.includes('batch_close')).map((e) => e.body);
  const apiStatus = close.flatMap((b) => b?.collectors ?? []).find((c) => c.componentName === 'api')?.status;
  assert.equal(apiStatus, 'CODE_COLLECTOR_OK', 'go-cover collector closed OK');

  console.log('go-react acceptance passed: change set, handleCart executed, handleRefund not executed.');
} catch (e) {
  failed = true;
  console.error(`go-react acceptance FAILED: ${e.message}`);
} finally {
  ingest?.kill();
  if (!keep && !failed) fs.rmSync(stage, { recursive: true, force: true });
  else console.error(`stage kept at ${stage}`);
}
process.exit(failed ? 1 : 0);
