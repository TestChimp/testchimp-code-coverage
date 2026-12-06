import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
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
