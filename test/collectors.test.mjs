import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  NodeInspectorCollector,
  buildCoveragePyRcfile,
  dotnetSnapshot,
  coveragePyReport,
  extractContainerClasses,
  unpackFatArchiveClasses,
  jacocoCliUrl,
  jacocoAgentUrl,
  JACOCO_VERSION,
  JACOCO_CLI_SHA256,
  JACOCO_AGENT_VERSION,
  jacocoDump,
  jacocoReportXml,
  ensureTool,
  probeNodeInspectorScripts,
  resolveContainer,
  sha256,
  normalizeSourcePath,
  parseJacocoXml,
  parseCoveragePyJson,
  v8ToLines,
  isServerSourceUrl,
  StaleClassesError,
  HelperError,
  helperStatus,
  helperReset,
  helperSnapshot,
  goCovdataTextfmt,
  dockerCopyOut,
  GO_SNAPSHOT_NAMES,
  RUST_SNAPSHOT_NAMES,
  RustProfileMismatchError,
  findLlvmTools,
  rustProfrawToLcov,
} from '../dist/index.js';
import { createServer } from 'node:http';
import { rmSync } from 'node:fs';

const JAC_DIR = '/tmp/jac';
const haveJacoco = existsSync(join(JAC_DIR, 'org.jacoco.cli-0.8.14-nodeps.jar')) && existsSync(join(JAC_DIR, 'org.jacoco.agent-0.8.14-runtime.jar'));

// Output is accumulated per child from the first call on and never consumed, so a
// wait started after the text was emitted (or after an earlier wait matched it) still sees it.
const outputs = new WeakMap();
function outputOf(child) {
  let o = outputs.get(child);
  if (!o) {
    o = { buf: '', listeners: new Set() };
    outputs.set(child, o);
    const on = (d) => {
      o.buf += d;
      for (const l of [...o.listeners]) l();
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
  }
  return o;
}

function waitFor(child, re, ms = 15000) {
  const o = outputOf(child);
  return new Promise((resolve, reject) => {
    const check = () => {
      const m = new RegExp(re.source, re.flags.replace(/[gy]/g, '')).exec(o.buf);
      if (!m) return false;
      clearTimeout(t);
      o.listeners.delete(check);
      resolve(m);
      return true;
    };
    const t = setTimeout(() => {
      o.listeners.delete(check);
      reject(new Error(`timeout waiting for ${re}: ${o.buf}`));
    }, ms);
    if (!check()) o.listeners.add(check);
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
  assert.match(jacocoCliUrl(), /org\.jacoco\.cli-0\.8\.14-nodeps\.jar$/);
});

test('jacoco pin is 0.8.14 with its digest, and the agent version matches it', () => {
  assert.equal(JACOCO_VERSION, '0.8.14');
  assert.equal(JACOCO_CLI_SHA256, '811c7f8c6b358c5d68a8973cfa867f6892be7a671b697a4b13c4b447e6daf75c');
  assert.match(jacocoCliUrl(), /\/org\.jacoco\.cli\/0\.8\.14\/org\.jacoco\.cli-0\.8\.14-nodeps\.jar$/);
  assert.equal(JACOCO_AGENT_VERSION, '0.8.14');
  assert.equal(JACOCO_AGENT_VERSION, JACOCO_VERSION);
  assert.match(jacocoAgentUrl(), /\/org\.jacoco\.agent\/0\.8\.14\/org\.jacoco\.agent-0\.8\.14-runtime\.jar$/);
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
    `-javaagent:${JAC_DIR}/org.jacoco.agent-0.8.14-runtime.jar=output=tcpserver,address=127.0.0.1,port=${port},includes=demo.*`,
    '-cp', join(dir, 'classes'), 'demo.Calc',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  await waitFor(child, /ready/);
  const jar = join(JAC_DIR, 'org.jacoco.cli-0.8.14-nodeps.jar');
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

test('resolveContainer handles direct names and compose:<file>:<service> selectors', async () => {
  assert.equal(await resolveContainer('my-container'), 'my-container');
  const calls = [];
  const id = await resolveContainer('compose:services/docker-compose.yml:featureservice', {
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      return { stdout: 'abc123def\n', stderr: '' };
    },
  });
  assert.equal(id, 'abc123def');
  assert.deepEqual(calls[0], ['docker', ['compose', '-f', 'services/docker-compose.yml', 'ps', '-q', 'featureservice']]);
});

test('unpackFatArchiveClasses & extractContainerClasses extract BOOT-INF/classes and matching BOOT-INF/lib jars', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-fatjar-'));
  const stage = join(dir, 'stage');
  mkdirSync(join(stage, 'BOOT-INF/classes/com/acme'), { recursive: true });
  mkdirSync(join(stage, 'BOOT-INF/lib'), { recursive: true });
  writeFileSync(join(stage, 'BOOT-INF/classes/com/acme/App.class'), Buffer.from([0xca, 0xfe, 0xba, 0xbe]));
  writeFileSync(join(stage, 'BOOT-INF/lib/feature-ingest-1.0.jar'), 'ingest-jar-bytes');
  writeFileSync(join(stage, 'BOOT-INF/lib/spring-core-6.0.jar'), 'spring-bytes');
  const fatJar = join(dir, 'app.jar');
  execFileSync('jar', ['cf', fatJar, '-C', stage, '.']);

  const unpacked = unpackFatArchiveClasses(fatJar, join(dir, 'out'), ['feature-ingest-*.jar']);
  assert.equal(unpacked.length, 2);
  assert.ok(existsSync(join(unpacked[0], 'com/acme/App.class')), 'App.class extracted under root package');
  assert.ok(unpacked[1].endsWith('feature-ingest-1.0.jar'), 'matching nested jar extracted');
  assert.equal(readFileSync(unpacked[1], 'utf8'), 'ingest-jar-bytes');

  // Via extractContainerClasses with mocked docker cp
  const dest = join(dir, 'extracted');
  const classfiles = await extractContainerClasses('my-java-c', '/app/app.jar', dest, {
    includeJars: ['feature-ingest-*.jar'],
    exec: async (cmd, args) => {
      if (cmd === 'docker' && args[0] === 'cp') {
        writeFileSync(join(args[2], 'app.jar'), readFileSync(fatJar));
      }
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(classfiles.length, 2);
  assert.ok(existsSync(join(classfiles[0], 'com/acme/App.class')));
});

test('dotnetSnapshot supports container docker exec + cp', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-dotnet-c-'));
  const out = join(dir, 'cobertura.xml');
  const calls = [];
  await dotnetSnapshot('billing-sess', out, {
    reset: true,
    container: 'compose:billing',
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      if (args[0] === 'compose') return { stdout: 'cid999\n', stderr: '' };
      if (args[0] === 'cp') writeFileSync(args[2], '<coverage/>');
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(readFileSync(out, 'utf8'), '<coverage/>');
  assert.equal(calls[0][0], 'docker');
  assert.deepEqual(calls[1].slice(0, 2), ['docker', calls[1][1]]);
  assert.ok(calls[1][1].includes('dotnet-coverage') && calls[1][1].includes('--reset'));
});

test('coveragePyReport generates [paths] coveragerc for pathMap and supports container exec', async () => {
  const rc = buildCoveragePyRcfile('/host/repo', { '/app': 'services/ml' });
  assert.match(rc, /\[paths\]/);
  assert.match(rc, /\/host\/repo\/services\/ml/);
  assert.match(rc, /\/app/);

  const dir = mkdtempSync(join(tmpdir(), 'tc-py-map-'));
  writeFileSync(join(dir, '.coverage.c1.1'), 'sqlite');
  const outJson = join(dir, 'out', 'cov.json');
  const seen = [];
  await coveragePyReport(dir, outJson, {
    repoRoot: '/host/repo',
    pathMap: { '/app': 'services/ml' },
    exec: async (_cmd, args) => {
      seen.push(args);
      if (args.includes('json')) {
        writeFileSync(outJson, '{"files":{"/host/repo/services/ml/views.py":{"executed_lines":[3],"missing_lines":[]}}}');
      }
      return { stdout: '', stderr: '' };
    },
  });
  assert.ok(seen[0].some((a) => a.startsWith('--rcfile=')), 'combine received --rcfile');
  assert.ok(seen[1].some((a) => a.startsWith('--rcfile=')), 'json received --rcfile');
});

test('probeNodeInspectorScripts samples scripts non-destructively without Profiler', async () => {
  const sent = [];
  const handlers = new Map();
  const fake = {
    onEvent(m, fn) {
      handlers.set(m, fn);
      return () => handlers.delete(m);
    },
    async send(m) {
      sent.push(m);
      if (m === 'Debugger.enable') {
        handlers.get('Debugger.scriptParsed')?.({ scriptId: '42', url: 'file:///app/dist/server.js' });
        handlers.get('Debugger.scriptParsed')?.({ scriptId: '43', url: 'file:///app/node_modules/x/index.js' });
      }
      if (m === 'Debugger.getScriptSource') {
        return { scriptSource: 'console.log(1);\n//# sourceMappingURL=server.js.map' };
      }
      return {};
    },
    close() {
      this.closed = true;
    },
  };
  const sampled = await probeNodeInspectorScripts('127.0.0.1:9229', {
    settleMs: 5,
    fetchJson: async () => [{ webSocketDebuggerUrl: 'ws://0.0.0.0:9229/abc' }],
    connect: async () => fake,
  });
  assert.equal(sampled.length, 1);
  assert.equal(sampled[0].url, 'file:///app/dist/server.js');
  assert.match(sampled[0].source, /sourceMappingURL=server\.js\.map/);
  assert.ok(!sent.some((m) => m.startsWith('Profiler.')), 'never touches Profiler');
  assert.ok(fake.closed);
});

async function withHelper(handler, fn) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `127.0.0.1:${server.address().port}`;
  try {
    return await fn(endpoint);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('helper: status, reset, snapshot', async () => {
  const dest = join(mkdtempSync(join(tmpdir(), 'tc-helper-')), 'nested', 'snap');
  const json = (res, code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const b64 = (s) => Buffer.from(s).toString('base64');
  let reset = 0;
  let evil = false;
  await withHelper(
    (req, res) => {
      if (req.url === '/testchimp/cover/status') return json(res, 200, { protocol: 1, runtime: 'go', ready: true, detail: 'ok' });
      if (req.url === '/testchimp/cover/reset' && req.method === 'POST') {
        reset++;
        res.writeHead(204);
        return res.end();
      }
      if (req.url === '/testchimp/cover/snapshot') {
        const files = evil
          ? [{ name: 'covmeta.abc', data: b64('m') }, { name: '../evil', data: b64('x') }]
          : [{ name: 'covmeta.abc', data: b64('meta-bytes') }, { name: 'covcounters.abc.1.2', data: b64('counter-bytes') }];
        return json(res, 200, { protocol: 1, files });
      }
      res.writeHead(404);
      res.end();
    },
    async (endpoint) => {
      assert.deepEqual(await helperStatus(endpoint), { protocol: 1, runtime: 'go', ready: true, detail: 'ok' });
      await helperReset(endpoint);
      assert.equal(reset, 1);
      const paths = await helperSnapshot(endpoint, dest, GO_SNAPSHOT_NAMES);
      assert.deepEqual(paths.map((p) => p.slice(dest.length + 1)).sort(), ['covcounters.abc.1.2', 'covmeta.abc']);
      assert.equal(readFileSync(join(dest, 'covmeta.abc'), 'utf8'), 'meta-bytes');
      assert.equal(readFileSync(join(dest, 'covcounters.abc.1.2'), 'utf8'), 'counter-bytes');
      // a bad name rejects the whole snapshot and writes nothing
      const dest2 = join(dest, '..', 'snap2');
      evil = true;
      await assert.rejects(() => helperSnapshot(endpoint, dest2, GO_SNAPSHOT_NAMES), HelperError);
      assert.equal(existsSync(join(dest2, 'covmeta.abc')), false);
    },
  );
  rmSync(dest, { recursive: true, force: true });
});

test('helper: Go snapshot names of real shape pass the allow-list', () => {
  assert.ok(GO_SNAPSHOT_NAMES.test('covmeta.0123456789abcdef0123456789abcdef'));
  assert.ok(GO_SNAPSHOT_NAMES.test('covcounters.0123456789abcdef0123456789abcdef.4242.1765700000123456789'));
  assert.ok(!GO_SNAPSHOT_NAMES.test('covmeta.a/b'));
  assert.ok(!GO_SNAPSHOT_NAMES.test('other.file'));
});

test('helper: rejects bad protocol, non-array files and non-OK status', async () => {
  let body = { protocol: 2, files: [] };
  let code = 200;
  await withHelper(
    (req, res) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    },
    async (endpoint) => {
      const dest = mkdtempSync(join(tmpdir(), 'tc-helper-'));
      await assert.rejects(() => helperSnapshot(endpoint, dest, GO_SNAPSHOT_NAMES), HelperError);
      body = { protocol: 1, files: 'nope' };
      await assert.rejects(() => helperSnapshot(endpoint, dest, GO_SNAPSHOT_NAMES), HelperError);
      code = 500;
      body = { error: 'boom' };
      await assert.rejects(() => helperSnapshot(endpoint, dest, GO_SNAPSHOT_NAMES), (e) => e instanceof HelperError && e.status === 500);
    },
  );
});

test('helper: reset 409 surfaces as HelperError', async () => {
  await withHelper(
    (req, res) => {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'counters cannot be reset in this covermode' }));
    },
    async (endpoint) => {
      await assert.rejects(
        () => helperReset(endpoint),
        (e) => e instanceof HelperError && e.status === 409 && /counters cannot be reset in this covermode/.test(e.message),
      );
    },
  );
  // network error is also a HelperError
  await assert.rejects(() => helperReset('127.0.0.1:1'), HelperError);
});

test('go: covdata textfmt runs the go tool', async () => {
  const calls = [];
  const dir = mkdtempSync(join(tmpdir(), 'tc-go-'));
  const out = join(dir, 'o.txt');
  const text = await goCovdataTextfmt('/d', out, {
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      writeFileSync(out, 'mode: atomic\n');
      return { stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(calls, [['go', 'tool', 'covdata', 'textfmt', '-i=/d', `-o=${out}`]]);
  assert.equal(text, 'mode: atomic\n');
});

test('docker: dockerCopyOut resolves the selector then docker cp', async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: 'cid123\n', stderr: '' };
  };
  await dockerCopyOut('compose:api', '/cov', '/host/dest', { exec });
  assert.deepEqual(calls, [
    ['docker', 'compose', 'ps', '-q', 'api'],
    ['docker', 'cp', 'cid123:/cov', '/host/dest'],
  ]);
});

const TOOLS = { profdata: '/t/llvm-profdata', cov: '/t/llvm-cov' };

test('rust tools: env override and sysroot lookup', async () => {
  const env = await findLlvmTools({ env: { LLVM_PROFDATA: '/a/p', LLVM_COV: '/a/c' }, exec: async () => { throw new Error('unused'); } });
  assert.deepEqual(env, { profdata: '/a/p', cov: '/a/c' });
  const sysroot = mkdtempSync(join(tmpdir(), 'tc-sysroot-'));
  const bin = join(sysroot, 'lib', 'rustlib', 'x86_64-unknown-linux-gnu', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'llvm-profdata'), '');
  writeFileSync(join(bin, 'llvm-cov'), '');
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return args[0] === '--print' ? { stdout: `${sysroot}\n`, stderr: '' } : { stdout: 'rustc 1.97.0\nhost: x86_64-unknown-linux-gnu\nrelease: 1.97.0\n', stderr: '' };
  };
  const found = await findLlvmTools({ env: {}, exec });
  assert.deepEqual(found, { profdata: join(bin, 'llvm-profdata'), cov: join(bin, 'llvm-cov') });
  assert.deepEqual(calls, [['rustc', '--print', 'sysroot'], ['rustc', '-vV']]);
});

test('rust tools: missing gives the rustup message', async () => {
  const sysroot = mkdtempSync(join(tmpdir(), 'tc-sysroot-'));
  const exec = async (cmd, args) =>
    args[0] === '--print' ? { stdout: sysroot, stderr: '' } : { stdout: 'host: x86_64-unknown-linux-gnu\n', stderr: '' };
  const msg = 'llvm tools not found: rustup component add llvm-tools-preview (they must come from the toolchain that built the binary)';
  await assert.rejects(findLlvmTools({ env: {}, exec }), { message: msg });
  await assert.rejects(findLlvmTools({ env: {}, exec: async () => { throw new Error('rustc not found'); } }), { message: msg });
});

test('rust tools: only one of LLVM_PROFDATA and LLVM_COV set is an error', async () => {
  await assert.rejects(findLlvmTools({ env: { LLVM_PROFDATA: '/a/p' } }), { message: 'set both LLVM_PROFDATA and LLVM_COV' });
  await assert.rejects(findLlvmTools({ env: { LLVM_COV: '/a/c' } }), { message: 'set both LLVM_PROFDATA and LLVM_COV' });
});

test('rust: profraw to lcov argument order', async () => {
  const calls = [];
  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: cmd === TOOLS.cov ? 'SF:/x/src/main.rs\nend_of_record\n' : '', stderr: '' };
  };
  const w = mkdtempSync(join(tmpdir(), 'rustw-'));
  const lcov = await rustProfrawToLcov(['/p/a.profraw', '/p/b.profraw'], '/b/app', w, { exec, tools: TOOLS });
  assert.equal(lcov, 'SF:/x/src/main.rs\nend_of_record\n');
  assert.deepEqual(calls, [
    ['/t/llvm-profdata', 'merge', '-sparse', '/p/a.profraw', '/p/b.profraw', '-o', join(w, 'merged.profdata')],
    ['/t/llvm-cov', 'export', '--check-binary-ids', '-format=lcov', `-instr-profile=${join(w, 'merged.profdata')}`, '-ignore-filename-regex=(\\.cargo/registry|/rustc/)', '/b/app'],
  ]);
  assert.ok(calls[1].includes('--check-binary-ids'));
});

test('rust: llvm failures are RustProfileMismatchError with a cause', async () => {
  const cases = [
    ['binary-mismatch', 'cov', "error: failed to load coverage: '/w/merged.profdata': Missing binary ID: 1f3215664f8f1c5d51ad710eca79831d9f791aee\nerror: could not load coverage information", /rebuilt|different binary/],
    ['version-mismatch', 'profdata', 'warning: old.profraw: raw profile version mismatch: Profile uses raw profile format version = 8; expected version = 10\nPLEASE update this tool to version in the raw profile, or regenerate raw profile with expected version.\nerror: no profile can be merged', /different toolchain/],
    ['not-instrumented', 'cov', "error: failed to load coverage: '/b/app': no coverage data found\nerror: could not load coverage information", /instrument-coverage/],
    ['no-profile', 'profdata', 'warning: junk.profraw: truncated profile data\nerror: no profile can be merged', /empty|gracefully/],
    ['other', 'cov', "error: /b/app: The file was not recognized as a valid object file", /could not read/],
  ];
  for (const [cause, failing, text, human] of cases) {
    const calls = [];
    const exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      if ((failing === 'profdata') === (cmd === TOOLS.profdata)) throw new Error(text);
      return { stdout: '', stderr: '' };
    };
    await assert.rejects(rustProfrawToLcov(['/p/a.profraw'], '/b/app', mkdtempSync(join(tmpdir(), 'rustw-')), { exec, tools: TOOLS }), (e) => {
      assert.ok(e instanceof RustProfileMismatchError);
      assert.equal(e.cause, cause);
      assert.equal(e.llvmText, text);
      assert.match(e.message, human);
      assert.ok(e.message.includes(text));
      return true;
    });
    if (failing === 'cov') assert.ok(calls[1].includes('--check-binary-ids'));
  }
  await assert.rejects(rustProfrawToLcov([], '/b/app', mkdtempSync(join(tmpdir(), 'rustw-')), { exec: async () => ({ stdout: '', stderr: '' }), tools: TOOLS }), (e) => e instanceof RustProfileMismatchError && e.cause === 'no-profile');
});

test('rust: creates the work dir (nested, not yet existing) before merging', async () => {
  const work = join(mkdtempSync(join(tmpdir(), 'rustw-')), 'a', 'out');
  assert.ok(!existsSync(work));
  const seen = [];
  const exec = async (cmd) => {
    seen.push([cmd, existsSync(work)]);
    return { stdout: '', stderr: '' };
  };
  await rustProfrawToLcov(['/p/a.profraw'], '/b/app', work, { exec, tools: TOOLS });
  assert.deepEqual(seen, [[TOOLS.profdata, true], [TOOLS.cov, true]]);
});

test('rust: an empty profile list does not create the work dir', async () => {
  const work = join(mkdtempSync(join(tmpdir(), 'rustw-')), 'never', 'out');
  await assert.rejects(rustProfrawToLcov([], '/b/app', work, { exec: async () => ({ stdout: '', stderr: '' }), tools: TOOLS }), RustProfileMismatchError);
  assert.ok(!existsSync(join(work, '..')));
});

let rustTools = null;
try {
  rustTools = await findLlvmTools();
  execFileSync('rustc', ['--version'], { stdio: 'ignore' });
} catch {
  rustTools = null;
}

test('rust: real llvm tools, profraw to lcov into a missing work dir', { skip: !rustTools && 'llvm-tools/rustc not available (rustup component add llvm-tools-preview)' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rustreal-'));
  writeFileSync(join(dir, 'a.rs'), 'fn main() { let n = std::env::args().count(); if n > 5 { println!("many"); } else { println!("few"); } }\n');
  const bin = join(dir, 'a');
  execFileSync('rustc', ['-C', 'instrument-coverage', '-C', 'codegen-units=1', 'a.rs', '-o', bin], { cwd: dir, stdio: 'pipe' });
  const prof = join(dir, 'prof');
  mkdirSync(prof);
  execFileSync(bin, [], { env: { ...process.env, LLVM_PROFILE_FILE: join(prof, 'a-%p.profraw') }, stdio: 'pipe' });
  const work = join(dir, 'does', 'not', 'exist');
  const lcov = await rustProfrawToLcov([join(prof, readdirSync(prof)[0])], bin, work, { tools: rustTools });
  assert.match(lcov, /^SF:/m);
  assert.match(lcov, /^DA:\d+,\d+/m);
  assert.ok(existsSync(join(work, 'merged.profdata')));
});

test('rust: snapshot names', () => {
  assert.ok(RUST_SNAPSHOT_NAMES.test('2806-1997848182653479398_0.profraw'));
  assert.ok(!RUST_SNAPSHOT_NAMES.test('../x.profraw'));
  assert.ok(!RUST_SNAPSHOT_NAMES.test('a.txt'));
});
