import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  NodeInspectorCollector,
  dotnetSnapshot,
  coveragePyReport,
  jacocoCliUrl,
  jacocoDump,
  jacocoReportXml,
  ensureTool,
  sha256,
  normalizeSourcePath,
  parseJacocoXml,
  parseCoveragePyJson,
  v8ToLines,
  isServerSourceUrl,
  StaleClassesError,
} from '../dist/index.js';

const JAC_DIR = '/tmp/jac';
const haveJacoco = existsSync(join(JAC_DIR, 'org.jacoco.cli-0.8.12-nodeps.jar')) && existsSync(join(JAC_DIR, 'org.jacoco.agent-0.8.12-runtime.jar'));

function waitFor(child, re, ms = 15000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${re}: ${buf}`)), ms);
    const on = (d) => {
      buf += d;
      const m = re.exec(buf);
      if (m) { clearTimeout(t); resolve(m); }
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
  });
}

test('node inspector: only server source files are read', () => {
  assert.equal(isServerSourceUrl('file:///app/src/a.js'), true);
  assert.equal(isServerSourceUrl('file:///app/node_modules/x/i.js'), false);
  assert.equal(isServerSourceUrl('node:internal/fs'), false);
  assert.equal(isServerSourceUrl(undefined), false);
});

test('node inspector: coverage of a plain JS server through a live inspector', async (t) => {
  // macOS temp dirs are symlinks; the inspector reports the real path, as git's top-level does.
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'tc-node-')));
  mkdirSync(join(repo, 'server'));
  const file = join(repo, 'server/app.js');
  writeFileSync(file, [
    'function used() {',
    '  return 1;',
    '}',
    'function unused() {',
    '  return 2;',
    '}',
    "process.stdin.on('data', () => { used(); console.log('ran'); });",
    "console.log('ready');",
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n'));
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', file], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const [, port] = await waitFor(child, /ws:\/\/127\.0\.0\.1:(\d+)\//);
  await waitFor(child, /ready/);
  const c = new NodeInspectorCollector([`127.0.0.1:${port}`]);
  await c.start();
  child.stdin.write('go\n');
  await waitFor(child, /ran/);
  const scripts = await c.collect();
  const mine = scripts.filter((s) => s.url.endsWith('server/app.js'));
  assert.equal(mine.length, 1);
  const cov = await v8ToLines(scripts, {
    getSource: (s) => s.url === mine[0].url ? mine[0].source : undefined,
    io: { readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } },
    normalize: (r) => normalizeSourcePath(r, { repoRoot: repo }),
    identity: (s) => normalizeSourcePath(s.url, { repoRoot: repo }),
  });
  const lc = cov.get('server/app.js');
  assert.ok(lc, 'maps to a repo file');
  assert.ok(lc.covered.has(2), 'body of used() ran');
  // V8 does not report functions that were loaded before measuring began and never ran: no evidence, not "covered".
  assert.ok(!lc.covered.has(5), 'body of unused() did not run');
});

test('node inspector: an endpoint nobody listens on is an error, not a hang', async () => {
  const c = new NodeInspectorCollector(['127.0.0.1:1']);
  await assert.rejects(c.start(), /no Node inspector answered/);
  assert.deepEqual(c.unreachable, ['127.0.0.1:1']);
});

test('tools: a download with the wrong digest is refused and not kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-tool-'));
  const dest = join(dir, 'x.jar');
  await assert.rejects(ensureTool('http://x', dest, sha256(Buffer.from('good')), async () => Buffer.from('evil')), /Refusing to run/);
  assert.equal(existsSync(dest), false);
  await ensureTool('http://x', dest, sha256(Buffer.from('good')), async () => Buffer.from('good'));
  assert.equal(readFileSync(dest, 'utf8'), 'good');
  assert.match(jacocoCliUrl(), /org\.jacoco\.cli-0\.8\.12-nodeps\.jar$/);
});

test('jacoco: dump command line, and a helpful error when the agent is not there', async () => {
  const calls = [];
  await jacocoDump('/j.jar', '127.0.0.1:6300', '/o.exec', { reset: true, exec: async (c, a) => (calls.push([c, a]), { stdout: '', stderr: '' }) });
  assert.deepEqual(calls[0], ['java', ['-jar', '/j.jar', 'dump', '--address', '127.0.0.1', '--port', '6300', '--destfile', '/o.exec', '--reset']]);
  await assert.rejects(jacocoDump('/j.jar', '127.0.0.1:6300', '/o', { reset: false, exec: async () => { throw new Error('boom'); } }), /javaagent/);
  await assert.rejects(jacocoDump('/j.jar', 'nonsense', '/o', { reset: false }), /bad JaCoCo endpoint/);
});

test('jacoco: live agent over TCP, with reset', { skip: !haveJacoco && 'jacoco jars not in /tmp/jac' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-jac-'));
  mkdirSync(join(dir, 'src/main/java/demo'), { recursive: true });
  mkdirSync(join(dir, 'classes'));
  writeFileSync(join(dir, 'src/main/java/demo/Calc.java'), [
    'package demo;',
    'public class Calc {',
    '  public static int used() {',
    '    return 1;',
    '  }',
    '  public static int unused() {',
    '    return 2;',
    '  }',
    '  public static void main(String[] a) throws Exception {',
    '    System.out.println("ready");',
    '    System.in.read();',
    '    used();',
    '    System.out.println("ran");',
    '    Thread.sleep(60000);',
    '  }',
    '}',
    '',
  ].join('\n'));
  execFileSync('javac', ['-d', join(dir, 'classes'), join(dir, 'src/main/java/demo/Calc.java')]);
  const port = 6300 + Math.floor(Math.random() * 500);
  const child = spawn('java', [
    `-javaagent:${JAC_DIR}/org.jacoco.agent-0.8.12-runtime.jar=output=tcpserver,address=127.0.0.1,port=${port},includes=demo.*`,
    '-cp', join(dir, 'classes'), 'demo.Calc',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  await waitFor(child, /ready/);
  const jar = join(JAC_DIR, 'org.jacoco.cli-0.8.12-nodeps.jar');
  await jacocoDump(jar, `127.0.0.1:${port}`, join(dir, 'discard.exec'), { reset: true });
  child.stdin.write('go\n');
  await waitFor(child, /ran/);
  await jacocoDump(jar, `127.0.0.1:${port}`, join(dir, 'batch.exec'), { reset: true });
  const xml = await jacocoReportXml(jar, join(dir, 'batch.exec'), [join(dir, 'classes')], [join(dir, 'src/main/java')], join(dir, 'r.xml'));
  const cov = parseJacocoXml(xml, (p) => (p === 'demo/Calc.java' ? 'src/main/java/demo/Calc.java' : null));
  const lc = cov.get('src/main/java/demo/Calc.java');
  assert.ok(lc.covered.has(4), 'used() body ran');
  assert.ok(lc.executable.has(7) && !lc.covered.has(7), 'unused() body did not');
});

test('dotnet-coverage: snapshot command line (experimental, faked tool)', async () => {
  const calls = [];
  await dotnetSnapshot('sess', '/o.xml', { reset: true, exec: async (c, a) => (calls.push([c, a]), { stdout: '', stderr: '' }) });
  assert.deepEqual(calls[0], ['dotnet-coverage', ['snapshot', '--output', '/o.xml', '--output-format', 'cobertura', '--reset', 'sess']]);
  await assert.rejects(dotnetSnapshot('s', '/o', { reset: false, exec: async () => { throw new Error('x'); } }), /dotnet tool install/);
});

test('coverage.py: combine then json; says what to do when nothing was written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-py-'));
  await assert.rejects(coveragePyReport(dir, join(dir, 'o.json')), /no coverage data/);
  writeFileSync(join(dir, '.coverage.host.1'), 'x');
  const calls = [];
  const exec = async (c, a) => { calls.push(a.slice(0, 3)); if (a[2] === 'json') writeFileSync(join(dir, 'o.json'), '{"files":{"app/x.py":{"executed_lines":[1],"missing_lines":[2]}}}'); return { stdout: '', stderr: '' }; };
  const json = await coveragePyReport(dir, join(dir, 'o.json'), { exec });
  assert.deepEqual(calls.map((c) => c[1]), ['coverage', 'coverage']);
  const cov = parseCoveragePyJson(json, (p) => p);
  assert.ok(cov.get('app/x.py').covered.has(1) && !cov.get('app/x.py').covered.has(2));
});

function fakeClient(over = {}) {
  const sent = [];
  return {
    sent,
    close() { this.closed = true; },
    async send(method) {
      sent.push(method);
      if (over[method]) return over[method]();
      if (method === 'Profiler.takePreciseCoverage') return { result: [{ url: 'file:///app/a.js', scriptId: '1', functions: [] }] };
      if (method === 'Debugger.getScriptSource') return { scriptSource: 'x' };
      return {};
    },
  };
}

test('one dead inspector target does not lose the others, and every socket is closed', async () => {
  const good = fakeClient();
  const dead = fakeClient({ 'Profiler.takePreciseCoverage': () => { throw new Error('socket closed'); } });
  const clients = { 'ws://h:1/a': dead, 'ws://h:1/b': good };
  const c = new NodeInspectorCollector(
    ['h:1'],
    async () => [{ webSocketDebuggerUrl: 'ws://x/a' }, { webSocketDebuggerUrl: 'ws://x/b' }],
    async (u) => clients[u],
  );
  await c.start();
  const out = await c.collect();
  assert.equal(out.length, 1);
  assert.ok(dead.closed && good.closed);
  assert.deepEqual(c.unreachable, ['h:1']);
});

test('start closes a socket whose setup failed', async () => {
  const bad = fakeClient({ 'Debugger.enable': () => { throw new Error('paused'); } });
  const c = new NodeInspectorCollector(['h:1'], async () => [{ webSocketDebuggerUrl: 'ws://x/a' }], async () => bad);
  await assert.rejects(c.start(), /no Node inspector answered/);
  assert.ok(bad.closed);
});

test('jacoco report with mismatched classes is a StaleClassesError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jr-'));
  const out = join(dir, 'r.xml');
  writeFileSync(out, '<report/>');
  const exec = async () => ({ stdout: '', stderr: '[WARN] Classes in bundle \'x\' do not match with execution data.' });
  await assert.rejects(jacocoReportXml('j.jar', 'e.exec', ['c'], ['s'], out, exec), StaleClassesError);
});

test('ensureTool surfaces an HTTP failure from the downloader', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'et-'));
  await assert.rejects(ensureTool('http://x', join(dir, 'a.jar'), 'abc', async () => { throw new Error('download failed: HTTP 503'); }), /503/);
});
