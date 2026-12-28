import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { test } from 'node:test';
import {
  extractSourceMapRef,
  loadSourceMap,
  NodeInspectorCollector,
  normalizeSourcePath,
  v8ToLines,
} from '../dist/index.js';

const C = '//' + '# sourceMappingURL=';
const io = { readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } } };

const tempRepo = () => realpathSync(mkdtempSync(join(tmpdir(), 'tc-trial-')));

function write(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function waitFor(child, re) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${re}: ${buf}`)), 15000);
    const on = (d) => {
      buf += d;
      const m = re.exec(buf);
      if (!m) return;
      clearTimeout(timer);
      child.stdout.off('data', on);
      child.stderr.off('data', on);
      resolve(m);
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
  });
}

/** Start `entry` with an inspector, attach, send one line to stdin, and read what ran. */
async function measure(t, repo, entry, { cwd, collect } = {}) {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', entry], { cwd: cwd ?? repo, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const ready = waitFor(child, /ready/);
  const [, port] = await waitFor(child, /ws:\/\/127\.0\.0\.1:(\d+)\//);
  await ready;
  const c = new NodeInspectorCollector([`127.0.0.1:${port}`]);
  await c.start();
  child.stdin.write('go\n');
  await waitFor(child, /ran/);
  const scripts = await c.collect(collect);
  child.kill();
  return { c, scripts };
}

const toLines = (repo, scripts) =>
  v8ToLines(scripts, {
    getSource: (s) => s.source,
    io,
    normalize: (r) => normalizeSourcePath(r, { repoRoot: repo }),
    identity: (s) => normalizeSourcePath(s.url, { repoRoot: repo }),
    unreportedAsUncovered: true,
  });

const SERVE = [
  "process.stdin.on('data', () => { run(); console.log('ran'); });",
  "console.log('ready');",
  'setInterval(() => {}, 1000);',
];

test('source map comments are found wherever 0.5.1 found them, but not in strings', () => {
  const found = (src) => extractSourceMapRef(src)?.ref;
  // vite-node and module wrappers put code after the comment.
  assert.equal(found(`(async()=>{{a();\n${C}a.map\n}}`), 'a.map');
  assert.equal(found(`(function (exports) { a();\n${C}a.map\n});`), 'a.map');
  assert.equal(found(`(function () {\na();\n${C}a.map\n}).call(this, module.exports);`), 'a.map');
  // The shapes tools write at the end of a file.
  assert.equal(found(`a();\n${C}a.map`), 'a.map');
  assert.equal(found(`a();\r\n${C}a.map\r\n\r\n`), 'a.map');
  assert.equal(found(`a();${C}a.map`), 'a.map');
  assert.equal(found(`a();\n  ${C}a.map  \n`), 'a.map');
  assert.equal(found(`a();\n${C}a.map\n//# sourceURL=webpack://a.js\n//# debugId=123\n`), 'a.map');
  assert.equal(found(`a();\n${C}old.map\n${C}new.map\n`), 'new.map');
  assert.equal(found(`a();\n${C}it's.js.map\n`), "it's.js.map");
  // Text inside a string or template is not a source map, and does not hide the real one.
  for (const text of [
    ['const t = `', C + 'data:application/json;base64,${b64}`;'].join('\n'),
    ['const t = `', C + '${url}', '`;'].join('\n'),
    `const s = "${C}x.map";`,
    `const s = '${C}x.map'`,
    `emit("\\n${C}x.map");`,
  ]) {
    assert.equal(extractSourceMapRef(text), null, text);
    assert.equal(found(`a();\n${C}real.map\n${text}\n`), 'real.map', text);
  }
});

test('a server that writes source maps in a template string is still measured', async (t) => {
  const repo = tempRepo();
  write(join(repo, 'server/app.js'), [
    "const { render } = require('./inline.js');",
    'function run() {',
    '  return render("e30=");',
    '}',
    ...SERVE,
    '',
  ].join('\n'));
  write(join(repo, 'server/inline.js'), [
    'exports.render = function render(b64) {',
    '  return `code',
    C + 'data:application/json;base64,${b64}`;',
    '};',
    '',
  ].join('\n'));
  const { scripts } = await measure(t, repo, join(repo, 'server/app.js'));
  const cov = await toLines(repo, scripts);
  assert.ok(cov.get('server/app.js')?.covered.has(3), 'app.js measured');
  assert.ok(cov.get('server/inline.js')?.covered.has(2), 'the file with the template string is measured as itself');
});

test('one bad source map does not lose the other scripts', async () => {
  const good = { url: 'file:///repo/good.js', source: 'a();\n', functions: [{ ranges: [{ startOffset: 0, endOffset: 5, count: 1 }] }] };
  const bad = (ref) => ({ url: 'file:///repo/bad.js', source: `a();\n${C}${ref}\n`, functions: good.functions });
  const refs = [
    'data:application/json;base64,bm90IGpzb24=', // not JSON
    'data:application/json,%E0%A4%A', // bad percent-encoding
    'data:application/json,null',
    'data:application/json,{"version":3,"sources":["a.ts"],"mappings":42}',
    'broken.js.map', // unreadable JSON on disk
  ];
  for (const ref of refs) {
    const cov = await v8ToLines([bad(ref), good], {
      getSource: (s) => s.source,
      io: { readFile: () => '{"version":3,' },
      normalize: (r) => normalizeSourcePath(r, { repoRoot: '/repo' }),
      identity: (s) => normalizeSourcePath(s.url, { repoRoot: '/repo' }),
    });
    assert.deepEqual([...cov.keys()], ['good.js'], `${ref}: the script with the bad map is left out, the other stays`);
  }
});

/** What `next build` with `output: 'standalone'` leaves: the chunk is copied, its map is not. */
function standaloneApp(appDir, inStandalone) {
  const repo = tempRepo();
  const app = join(repo, appDir);
  const chunk = [
    'exports.run = function run() {',
    '  return 1;',
    '};',
    C + 'route.js.map',
    '',
  ].join('\n');
  const map = JSON.stringify({ version: 3, sources: ['../../../src/route.ts'], names: [], mappings: 'AAAA;AACA;AACA' });
  write(join(app, 'src/route.ts'), 'export function run() {\n  return 1;\n}\n');
  write(join(app, '.next/server/chunks/route.js'), chunk);
  write(join(app, '.next/server/chunks/route.js.map'), map);
  const standalone = join(app, '.next/standalone', inStandalone);
  write(join(standalone, '.next/server/chunks/route.js'), chunk);
  write(join(standalone, 'server.js'), ["const { run } = require('./.next/server/chunks/route.js');", ...SERVE, ''].join('\n'));
  return { repo, app, standalone, map };
}

for (const [name, appDir, inStandalone] of [['app at the repo root', '', ''], ['app in a monorepo', 'apps/web', 'apps/web']]) {
  test(`Next.js standalone server maps to the source: ${name}`, async (t) => {
    const { repo, standalone } = standaloneApp(appDir, inStandalone);
    const { scripts } = await measure(t, repo, join(standalone, 'server.js'));
    const cov = await toLines(repo, scripts);
    const path = join(appDir, 'src/route.ts');
    assert.ok(cov.get(path)?.covered.has(2), `${path} in ${[...cov.keys()]}`);
  });
}

test('a standalone chunk that has its own map keeps using it', async () => {
  const { standalone, map } = standaloneApp('', '');
  const script = join(standalone, '.next/server/chunks/route.js');
  write(`${script}.map`, map);
  const loaded = await loadSourceMap(script, readFileSync(script, 'utf8'), io);
  assert.equal(loaded.mapUrl, `${script}.map`);
});

test('a standalone chunk that differs from the build output does not borrow its map', async (t) => {
  const { repo, app, standalone } = standaloneApp('', '');
  write(join(app, '.next/server/chunks/route.js'), `// rebuilt since\n${C}route.js.map\n`);
  const { scripts } = await measure(t, repo, join(standalone, 'server.js'));
  const cov = await toLines(repo, scripts);
  assert.equal(cov.get('src/route.ts'), undefined);
});

test('scripts that were loaded but never ran are listed only when asked for', async (t) => {
  const repo = tempRepo();
  write(join(repo, 'server/idle.js'), 'exports.idle = function idle() {\n  return 1;\n};\n');
  write(join(repo, 'server/app.js'), ["require('./idle.js');", 'function run() {}', ...SERVE, ''].join('\n'));
  const entry = join(repo, 'server/app.js');

  const plain = await measure(t, repo, entry);
  assert.deepEqual(plain.c.idle, []);
  assert.deepEqual(plain.scripts.map((s) => s.url.split('/').pop()), ['app.js']);

  const asked = await measure(t, repo, entry, { collect: { idle: true } });
  assert.deepEqual(asked.scripts.map((s) => s.url.split('/').pop()), ['app.js'], 'the result itself is unchanged');
  assert.deepEqual(asked.c.idle.map((s) => s.url.split('/').pop()), ['idle.js']);
  const lines = (await toLines(repo, asked.c.idle)).get('server/idle.js');
  assert.deepEqual([...lines.covered], []);
  assert.ok(lines.executable.has(2));
});
