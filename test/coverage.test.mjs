import assert from 'node:assert/strict';
import inspector from 'node:inspector';
import vm from 'node:vm';
import { test } from 'node:test';
import { transform } from 'esbuild';
import {
  applyPathMap,
  buildEvidence,
  buildTestBitsets,
  createV8PrepCache,
  decodeBitset,
  EvidenceAccumulator,
  encodeBitset,
  extractSourceMapRef,
  mergeEvidence,
  mergePathMaps,
  normalizeSourcePath,
  lineStarts,
  offsetStates,
  orderedFunctionIds,
  parseCoberturaXml,
  makeGoImportPathResolver,
  parseCoveragePyJson,
  parseGoCoverProfile,
  parseJacocoXml,
  parseLcov,
  readJvmPackage,
  resolveJvmSourceByPackage,
  scanSource,
  v8ToLines,
} from '../dist/index.js';

test('normalizeSourcePath leaves served http(s) URLs to the caller', () => {
  assert.equal(normalizeSourcePath('http://127.0.0.1:5000/src/math.ts', { repoRoot: '/work/repo' }), null);
  assert.equal(normalizeSourcePath('https://app.example.com/_next/static/x.js'), null);
});

test('normalizeSourcePath handles bundler prefixes', () => {
  const root = '/work/repo';
  const cases = [
    ['webpack://_N_E/./app/page.tsx', 'app/page.tsx'],
    ['webpack-internal:///(app-pages-browser)/./app/page.tsx', 'app/page.tsx'],
    ['turbopack:///[project]/lib/greet.ts', 'lib/greet.ts'],
    ['[project]/lib/greet.ts', 'lib/greet.ts'],
    ['file:///work/repo/src/a.ts', 'src/a.ts'],
    ['/@fs/work/repo/src/a.ts', 'src/a.ts'],
    ['/work/repo/src/a.ts?v=123', 'src/a.ts'],
    ['./src/a.ts', 'src/a.ts'],
    ['src/%5Bid%5D/page.tsx', 'src/[id]/page.tsx'],
    ['/work/repo/a/../b/c.ts', 'b/c.ts'],
  ];
  for (const [raw, want] of cases) assert.equal(normalizeSourcePath(raw, { repoRoot: root }), want, raw);
  const dropped = [
    'webpack://_N_E/./node_modules/react/index.js',
    '[turbopack]/runtime.js',
    '/other/repo/src/a.ts',
    '../../outside.ts',
    'webpack/runtime/hot',
    '<anonymous>',
    '',
  ];
  for (const raw of dropped) assert.equal(normalizeSourcePath(raw, { repoRoot: root }), null, raw);
  assert.equal(normalizeSourcePath('/abs/x.ts'), null, 'absolute without repoRoot is dropped');
});

test('extractSourceMapRef decodes percent-encoding and data URIs', () => {
  assert.deepEqual(extractSourceMapRef('x\n//# sourceMappingURL=%5Bturbopack%5D_runtime.js.map\n'), {
    ref: '[turbopack]_runtime.js.map',
  });
  const json = JSON.stringify({ version: 3, sources: [], mappings: '' });
  const b64 = Buffer.from(json).toString('base64');
  assert.deepEqual(extractSourceMapRef(`x\n//# sourceMappingURL=data:application/json;base64,${b64}`), { inlineJson: json });
  assert.equal(extractSourceMapRef('no map here'), null);
});

test('offsetStates: innermost range wins', () => {
  const states = offsetStates(
    {
      url: 'x',
      functions: [
        { ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] },
        { ranges: [{ startOffset: 4, endOffset: 6, count: 0 }] },
      ],
    },
    10,
  );
  assert.deepEqual([...states], [1, 1, 1, 1, 2, 2, 1, 1, 1, 1]);
});

const TS = [
  'export function a(x: number) {', // 1
  '  if (x > 0) {', // 2
  '    return 1;', // 3
  '  }', // 4
  '  return 2;', // 5
  '}', // 6
  'export function b() {', // 7
  '  return 3;', // 8
  '}', // 9
].join('\n');

async function runV8(callA) {
  const { code } = await transform(TS, { loader: 'ts', sourcemap: 'inline', sourcefile: 'src/m.ts', format: 'iife', globalName: 'M' });
  const session = new inspector.Session();
  session.connect();
  const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, r) => (e ? rej(e) : res(r))));
  await post('Profiler.enable');
  await post('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
  const url = 'file:///tmp/tc-cov-test/m.js';
  vm.runInThisContext(code, { filename: url });
  if (callA) globalThis.M.a(1);
  const { result } = await post('Profiler.takePreciseCoverage');
  await post('Profiler.stopPreciseCoverage');
  session.disconnect();
  return { code, scripts: result.filter((s) => s.url === url) };
}

test('v8ToLines maps real inspector coverage to source lines', async () => {
  const { code, scripts } = await runV8(true);
  assert.equal(scripts.length, 1);
  const cov = await v8ToLines(scripts, {
    getSource: () => code,
    io: { readFile: () => undefined },
    normalize: (src) => normalizeSourcePath(src, { repoRoot: '/tmp/tc-cov-test' }),
  });
  const lc = cov.get('src/m.ts');
  assert.ok(lc, `no coverage for src/m.ts; have ${[...cov.keys()]}`);
  assert.ok(lc.covered.has(3), 'return 1 ran');
  assert.ok(lc.executable.has(5) && !lc.covered.has(5), 'return 2 is measurable but did not run');
  assert.ok(lc.executable.has(8) && !lc.covered.has(8), 'b never ran');

  const inv = await scanSource('src/m.ts', TS);
  const file = { ...inv, blobSha: 'x', componentName: 'web' };
  const ev = buildEvidence([file], cov, 'CLIENT');
  const a = ev.units.find((u) => u.signature.startsWith('a('));
  const b = ev.units.find((u) => u.signature.startsWith('b('));
  assert.ok(a && b, ev.units.map((u) => u.signature).join('|'));
  assert.ok(a.coveredRelLines.length > 0 && a.coveredRelLines.length < a.executableRelLines.length, 'a is partial');
  assert.equal(b.coveredRelLines.length, 0, 'b is uncovered');
  assert.ok(b.executableRelLines.length > 0);
  assert.equal(a.side, 'CLIENT');
  assert.equal(a.componentName, 'web');
});

const plain = (cov) =>
  Object.fromEntries([...cov].map(([p, lc]) => [p, { e: [...lc.executable].sort((a, b) => a - b), c: [...lc.covered].sort((a, b) => a - b) }]));

test('v8ToLines prepCache: same lines as uncached, and the source and map are read once per script', async () => {
  const ran = await runV8(true);
  const idle = await runV8(false);
  const prepCache = createV8PrepCache();
  let reads = 0;
  const opts = (cache) => ({
    getSource: () => {
      reads++;
      return ran.code;
    },
    io: { readFile: () => undefined },
    normalize: (src) => normalizeSourcePath(src, { repoRoot: '/tmp/tc-cov-test' }),
    prepCache: cache,
  });
  const keyed = (scripts) => scripts.map((s) => ({ ...s, scriptId: 'h1' }));
  for (const run of [ran, idle, ran]) {
    const want = plain(await v8ToLines(run.scripts, opts(undefined)));
    reads = 0;
    const got = plain(await v8ToLines(keyed(run.scripts), opts(prepCache)));
    assert.deepEqual(got, want);
    assert.ok(reads <= 1);
  }
  reads = 0;
  await v8ToLines(keyed(ran.scripts), opts(prepCache));
  assert.equal(reads, 0, 'cached scripts do not read their source again');

  const src = 'a();\n\n  b();\nc();';
  const script = { url: 'x.js', scriptId: 'id1', functions: [{ ranges: [{ startOffset: 0, endOffset: src.length, count: 1 }] }, { ranges: [{ startOffset: 8, endOffset: 12, count: 0 }] }] };
  const idOpts = (cache) => ({ getSource: () => src, io: { readFile: () => undefined }, normalize: () => null, identity: () => 'x.js', prepCache: cache });
  const idCache = createV8PrepCache();
  assert.deepEqual(plain(await v8ToLines([script], idOpts(idCache))), plain(await v8ToLines([script], idOpts(undefined))));
  assert.deepEqual(plain(await v8ToLines([script], idOpts(idCache))), { 'x.js': { e: [1, 3, 4], c: [1, 4] } });
});

test('EvidenceAccumulator matches mergeEvidence when fed one test at a time', () => {
  const base = { functionId: 'f', bodyHash: 'h1', side: 'CLIENT', componentName: 'web', path: 'a.ts', signature: 's' };
  const tests = [
    [{ ...base, executableRelLines: [0, 2], coveredRelLines: [0] }, { ...base, functionId: 'g', executableRelLines: [1], coveredRelLines: [] }],
    [{ ...base, executableRelLines: [1, 2], coveredRelLines: [2] }],
    [{ ...base, bodyHash: 'h2', executableRelLines: [0], coveredRelLines: [0] }],
  ];
  const acc = new EvidenceAccumulator();
  for (const t of tests) acc.add(t);
  const key = (u) => `${u.functionId}|${u.bodyHash}`;
  const sortBy = (l) => [...l].sort((a, b) => key(a).localeCompare(key(b)));
  assert.deepEqual(sortBy(acc.values()), sortBy(mergeEvidence(tests.flat())));
  assert.equal(acc.size, 3);
  assert.deepEqual(acc.values().find((u) => u.functionId === 'f' && u.bodyHash === 'h1').executableRelLines, [0, 1, 2]);
});

const JACOCO = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<!DOCTYPE report PUBLIC "-//JACOCO//DTD Report 1.1//EN" "report.dtd">
<report name="x"><package name="demo"><class name="demo/Server" sourcefilename="Server.java"/>
<sourcefile name="Server.java"><line nr="4" mi="3" ci="0"/><line nr="6" mi="0" ci="3"/><line nr="14" mi="5" ci="17"/><line nr="15" mi="0" ci="0"/></sourcefile>
</package><package name="other"><sourcefile name="Skip.java"><line nr="1" mi="0" ci="1"/></sourcefile></package></report>`;

test('parseJacocoXml: ci>0 is covered; skips unresolved and zero-instruction lines', () => {
  const cov = parseJacocoXml(JACOCO, (p) => (p === 'demo/Server.java' ? 'src/main/java/demo/Server.java' : null));
  assert.deepEqual([...cov.keys()], ['src/main/java/demo/Server.java']);
  const lc = cov.get('src/main/java/demo/Server.java');
  assert.deepEqual([...lc.executable].sort((a, b) => a - b), [4, 6, 14]);
  assert.deepEqual([...lc.covered].sort((a, b) => a - b), [6, 14]);
});

test('parseCoberturaXml ORs hits across methods and resolves paths', () => {
  const xml = `<coverage><packages><package><classes>
<class name="G" filename="/repo/Svc/G.cs"><methods><method name="A"><lines><line number="5" hits="0"/></lines></method>
<method name="B"><lines><line number="5" hits="2"/><line number="6" hits="0"/></lines></method></methods>
<lines><line number="5" hits="2"/><line number="6" hits="0"/></lines></class>
<class name="Z" filename="/elsewhere/Z.cs"><lines><line number="1" hits="1"/></lines></class>
</classes></package></packages></coverage>`;
  const cov = parseCoberturaXml(xml, (p) => (p.startsWith('/repo/') ? p.slice(6) : null));
  assert.deepEqual([...cov.keys()], ['Svc/G.cs']);
  const lc = cov.get('Svc/G.cs');
  assert.deepEqual([...lc.covered], [5]);
  assert.deepEqual([...lc.executable].sort(), [5, 6]);
});

test('parseCoveragePyJson', () => {
  const cov = parseCoveragePyJson(
    { files: { 'app.py': { executed_lines: [1, 2], missing_lines: [5] }, '/x/venv/y.py': { executed_lines: [1], missing_lines: [] } } },
    (p) => (p === 'app.py' ? p : null),
  );
  assert.deepEqual([...cov.keys()], ['app.py']);
  assert.deepEqual([...cov.get('app.py').covered], [1, 2]);
  assert.deepEqual([...cov.get('app.py').executable].sort(), [1, 2, 5]);
});

test('mergeEvidence unions lines per (functionId, bodyHash, side) and never mixes bodyHashes', () => {
  const base = { functionId: 'f', bodyHash: 'h1', side: 'SERVER', componentName: 'api', path: 'a.ts', signature: 's' };
  const merged = mergeEvidence([
    { ...base, executableRelLines: [0, 1, 2], coveredRelLines: [0] },
    { ...base, executableRelLines: [0, 1, 2], coveredRelLines: [2] },
    { ...base, bodyHash: 'h2', executableRelLines: [0], coveredRelLines: [0] },
  ]);
  assert.equal(merged.length, 2);
  const h1 = merged.find((m) => m.bodyHash === 'h1');
  assert.deepEqual(h1.coveredRelLines, [0, 2]);
});

test('bitsets round trip, including sizes that are not multiples of 8', () => {
  for (const n of [0, 1, 7, 8, 9, 64, 1001]) {
    const order = Array.from({ length: n }, (_, i) => `f${String(i).padStart(5, '0')}`);
    const present = new Set(order.filter((_, i) => i % 3 === 0));
    assert.deepEqual(decodeBitset(order, encodeBitset(order, present)), present, `n=${n}`);
  }
  const { functionIds, tests } = buildTestBitsets(['b', 'a', 'c', 'a'], new Map([['t1', new Set(['c'])]]));
  assert.deepEqual(functionIds, ['a', 'b', 'c']);
  assert.deepEqual(decodeBitset(functionIds, tests.t1), new Set(['c']));
});

test('declaration line is ignored when the body has measurable lines', async () => {
  const src = ['def f(x):', '    y = x + 1', '    return y', '', 'def g(): return 1'].join('\n');
  const inv = await scanSource('app.py', src);
  const file = { ...inv, blobSha: 'x', componentName: 'api' };
  // coverage.py: `def` lines run at import; f's body never ran.
  const cov = parseCoveragePyJson({ files: { 'app.py': { executed_lines: [1, 5], missing_lines: [2, 3] } } }, (p) => p);
  const ev = buildEvidence([file], cov, 'SERVER');
  const f = ev.units.find((u) => u.signature.startsWith('f('));
  const g = ev.units.find((u) => u.signature.startsWith('g('));
  assert.deepEqual(f.coveredRelLines, [], 'import-time def line must not make f look executed');
  assert.ok(!f.executableRelLines.includes(0));
  assert.ok(g.coveredRelLines.length === 1, 'one-liner keeps its only line');
});

test('review: repo dirs named webpack / *-internal survive; Windows and scoped namespaces', () => {
  const root = '/repo';
  assert.equal(normalizeSourcePath('webpack/config.ts', { repoRoot: root }), 'webpack/config.ts');
  assert.equal(normalizeSourcePath('/repo/webpack/a.ts', { repoRoot: root }), 'webpack/a.ts');
  assert.equal(normalizeSourcePath('core-internal/src/a.ts', { repoRoot: root }), 'core-internal/src/a.ts');
  assert.equal(normalizeSourcePath('/repo/app-internal/a.ts', { repoRoot: root }), 'app-internal/a.ts');
  assert.equal(normalizeSourcePath('webpack://ns/webpack/runtime/hot'), null);
  assert.equal(normalizeSourcePath('C:\\repo\\src\\a.ts', { repoRoot: 'C:/repo' }), 'src/a.ts');
  assert.equal(normalizeSourcePath('file:///C:/repo/src/a.ts', { repoRoot: 'C:\\repo' }), 'src/a.ts');
  assert.equal(normalizeSourcePath('file:///c:/Repo/src/a.ts', { repoRoot: 'C:/repo' }), 'src/a.ts');
  assert.equal(normalizeSourcePath('webpack://@scope/name/./src/a.ts', { repoRoot: root }), 'src/a.ts');
  assert.equal(normalizeSourcePath('webpack://name/src/a.ts', { repoRoot: root }), 'src/a.ts');
  assert.equal(normalizeSourcePath('/repo/src/a%3Fb.ts', { repoRoot: root }), 'src/a?b.ts');
});

test('review: cobertura <source> roots reach the resolver (coverage.py)', () => {
  const xml = `<coverage><sources><source>/repo/svc</source></sources><packages><package><classes>
<class name="m" filename="pkg/mod.py"><lines><line number="3" hits="1"/></lines></class></classes></package></packages></coverage>`;
  const cov = parseCoberturaXml(xml, (p, sources) => (sources?.length ? `${sources[0].replace('/repo/', '')}/${p}` : null));
  assert.deepEqual([...cov.keys()], ['svc/pkg/mod.py']);
});

test('review: decorated python function never called is not covered by its decorator/def lines', async () => {
  const src = ['@app.get("/x")', 'def view():', '    a = 1', '    return a'].join('\n');
  const inv = await scanSource('app.py', src);
  const file = { ...inv, blobSha: 'x', componentName: 'api' };
  const cov = parseCoveragePyJson({ files: { 'app.py': { executed_lines: [1, 2], missing_lines: [3, 4] } } }, (p) => p);
  const ev = buildEvidence([file], cov, 'SERVER');
  const u = ev.units.find((x) => x.signature.startsWith('view('));
  assert.ok(u.executableRelLines.length > 0);
  assert.equal(u.coveredRelLines.length, 0);
  assert.ok(u.executableRelLines.every((r) => r >= 2), `got ${u.executableRelLines}`);
});

test('review: uncalled one-line arrow is not covered by module-level wiring (real V8)', async () => {
  const ts = ['export const f = (x: number) => x + 1;', 'export const g = (x: number) => x + 2;'].join('\n');
  const { code } = await transform(ts, { loader: 'ts', sourcemap: 'inline', sourcefile: 'src/n.ts', format: 'iife', globalName: 'N' });
  const session = new inspector.Session();
  session.connect();
  const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, r) => (e ? rej(e) : res(r))));
  await post('Profiler.enable');
  await post('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
  const url = 'file:///tmp/tc-cov-test/n.js';
  vm.runInThisContext(code, { filename: url });
  globalThis.N.g(1); // g called, f never
  const { result } = await post('Profiler.takePreciseCoverage');
  await post('Profiler.stopPreciseCoverage');
  session.disconnect();
  const cov = await v8ToLines(result.filter((s) => s.url === url), {
    getSource: () => code,
    io: { readFile: () => undefined },
    normalize: (s) => normalizeSourcePath(s, { repoRoot: '/tmp/tc-cov-test' }),
  });
  const lc = cov.get('src/n.ts');
  assert.ok(lc.executable.has(1) && !lc.covered.has(1), 'f never ran');
  assert.ok(lc.covered.has(2), 'g ran');
});

test('review: lineStarts honours \\r, \\r\\n and U+2028; equal-size nested ranges; unknown paths reported', async () => {
  assert.deepEqual(lineStarts('a\nb\r\nc\rd\u2028e'), [0, 2, 5, 7, 9]);
  const states = offsetStates(
    { url: 'x', functions: [{ ranges: [{ startOffset: 0, endOffset: 4, count: 1 }] }, { ranges: [{ startOffset: 0, endOffset: 4, count: 0 }] }] },
    4,
  );
  assert.deepEqual([...states], [2, 2, 2, 2], 'later equal-size range overrides (stable sort)');
  const ev = buildEvidence([], new Map([['gone.ts', { executable: new Set([1]), covered: new Set([1]) }]]), 'SERVER');
  assert.deepEqual(ev.unknownPaths, ['gone.ts']);
});

test('review: bitset fixed vector (LSB-first) with non-BMP ids sorted by UTF-16 code units', () => {
  const order = orderedFunctionIds(['b', '\u{1F600}', 'a', '\uFF21']);
  // UTF-16 code-unit order: the surrogate pair (0xD83D..) sorts before U+FF21, unlike code-point order.
  assert.deepEqual(order, ['a', 'b', '\u{1F600}', '\uFF21']);
  assert.equal(encodeBitset(order, new Set(['a', '\u{1F600}'])), Buffer.from([0b101]).toString('base64'));
});

test('v8ToLines: unreportedAsUncovered marks code V8 never reported as not executed (late-attached Node inspector)', async () => {
  const src = 'function a() {\n  return 1;\n}\nfunction never() {\n  return 2;\n}\na();\n';
  // V8 attached after startup: only `a` ran afterwards; `never` was never compiled so it is absent.
  const script = { url: 'file:///r/x.js', functions: [{ functionName: 'a', ranges: [{ startOffset: 0, endOffset: 30, count: 1 }] }] };
  const run = (extra) => v8ToLines([script], { getSource: () => src, io: { readFile: () => undefined, fetchText: async () => undefined }, normalize: () => null, identity: () => 'x.js', ...extra });
  const plain = await run({});
  assert.equal(plain.get('x.js').executable.has(5), false, 'default: unreported lines stay unmeasured');
  const lenient = await run({ unreportedAsUncovered: true });
  assert.equal(lenient.get('x.js').executable.has(5), true);
  assert.equal(lenient.get('x.js').covered.has(5), false);
  assert.equal(lenient.get('x.js').covered.has(2), true);
});

test('pathMap rewrites containerized paths (longest prefix wins) and external source maps resolve via resolveLocalPath', async () => {
  const map = mergePathMaps({ '/app': 'services/scriptservice' }, { '/app/shared': 'packages/shared' });
  assert.equal(applyPathMap('/app/server.ts', map), 'services/scriptservice/server.ts');
  assert.equal(applyPathMap('file:///app/dist/../handlers/run.ts', map), 'services/scriptservice/handlers/run.ts');
  assert.equal(applyPathMap('/app/shared/util.ts', map), 'packages/shared/util.ts');
  assert.equal(normalizeSourcePath('file:///app/server.ts', { repoRoot: '/host/repo', pathMap: map }), 'services/scriptservice/server.ts');
  assert.equal(normalizeSourcePath('/app/node_modules/express/index.js', { repoRoot: '/host/repo', pathMap: map }), null);
  // Root mapping to empty string (single-service repo mounted at /src)
  assert.equal(normalizeSourcePath('/src/Program.cs', { repoRoot: '/host/repo', pathMap: { '/src': '' } }), 'Program.cs');

  // Containerized V8 script with external .js.map resolved through resolveLocalPath + pathMap
  const ts = [
    'export function handler(ok: boolean) {', // 1
    '  if (ok) {', // 2
    '    return "yes";', // 3
    '  }', // 4
    '  return "no";', // 5
    '}', // 6
  ].join('\n');
  const { code, map: rawMap } = await transform(ts, {
    loader: 'ts',
    sourcemap: 'external',
    sourcefile: '../server.ts',
    format: 'iife',
    globalName: 'CMod',
  });
  const jsWithRef = `${code}\n//# sourceMappingURL=server.js.map\n`;
  const scriptUrl = 'file:///app/dist/server.js';
  const session = new inspector.Session();
  session.connect();
  const post = (m, p) => new Promise((res, rej) => session.post(m, p, (e, r) => (e ? rej(e) : res(r))));
  await post('Profiler.enable');
  await post('Profiler.startPreciseCoverage', { callCount: false, detailed: true });
  vm.runInThisContext(jsWithRef, { filename: scriptUrl });
  globalThis.CMod.handler(true);
  const { result: taken } = await post('Profiler.takePreciseCoverage');
  await post('Profiler.stopPreciseCoverage');
  session.disconnect();
  const cov = await v8ToLines(taken.filter((s) => s.url === scriptUrl), {
    getSource: () => jsWithRef,
    io: {
      resolveLocalPath: (abs) => (abs === '/app/dist/server.js.map' ? '/host/repo/services/scriptservice/dist/server.js.map' : undefined),
      readFile: (p) => (p === '/host/repo/services/scriptservice/dist/server.js.map' ? rawMap : undefined),
    },
    normalize: (s) => normalizeSourcePath(s, { repoRoot: '/host/repo', pathMap: { '/app': 'services/scriptservice' } }),
  });
  const lc = cov.get('services/scriptservice/server.ts');
  assert.ok(lc, `expected services/scriptservice/server.ts, got ${[...cov.keys()]}`);
  assert.ok(lc.covered.has(3), 'return "yes" covered');
  assert.ok(lc.executable.has(5) && !lc.covered.has(5), 'unreached return uncovered');
});

const goIdent = (p) => p;

test('go profile: blocks to lines', () => {
  const cov = parseGoCoverProfile(
    'mode: atomic\nexample.com/svc/h.go:5.30,7.2 2 3\nexample.com/svc/h.go:9.30,11.2 1 0\n',
    goIdent,
  );
  const lc = cov.get('example.com/svc/h.go');
  assert.deepEqual([...lc.executable].sort((a, b) => a - b), [5, 6, 7, 9, 10, 11]);
  assert.deepEqual([...lc.covered].sort((a, b) => a - b), [5, 6, 7]);
});

test('go profile: overlapping blocks OR', () => {
  const a = parseGoCoverProfile('mode: set\nx/a.go:5.1,7.2 1 0\nx/a.go:7.5,8.2 1 2\n', goIdent).get('x/a.go');
  assert.ok(a.covered.has(7));
  assert.ok(!a.covered.has(5));
  const b = parseGoCoverProfile('mode: set\nx/a.go:7.5,8.2 1 2\nx/a.go:5.1,7.2 1 0\n', goIdent).get('x/a.go');
  assert.ok(b.covered.has(7));
});

test('go profile: a malformed huge end line is capped instead of spinning', () => {
  const t0 = Date.now();
  const cov = parseGoCoverProfile('mode: set\nx/a.go:1.1,4000000000.1 1 1\nx/b.go:5.1,6.2 1 1\n', goIdent);
  assert.ok(Date.now() - t0 < 5000, 'returns promptly');
  const a = cov.get('x/a.go');
  assert.equal(a.executable.size, 100000);
  assert.ok(a.executable.has(1) && a.executable.has(100000) && !a.executable.has(100001));
  assert.deepEqual([...cov.get('x/b.go').executable].sort((x, y) => x - y), [5, 6], 'later blocks still parse');
});

test('go profile: deps dropped, malformed and blank lines skipped', () => {
  const resolve = (p) => (p.startsWith('example.com/') ? p.slice('example.com/'.length) : null);
  const cov = parseGoCoverProfile(
    'mode: count\n\ngolang.org/x/net/http2/h.go:1.1,3.2 1 5\ngarbage\nexample.com/a.go:1.1,2.2 1 1\n',
    resolve,
  );
  assert.deepEqual([...cov.keys()], ['a.go']);
});

test('go resolver: nested modules', () => {
  const resolve = makeGoImportPathResolver(
    [
      { dir: '', module: 'example.com/mono' },
      { dir: 'svc/billing', module: 'example.com/mono/svc/billing' },
    ],
    new Set(['svc/billing/b.go', 'web/w.go', 'x.go']),
  );
  assert.equal(resolve('example.com/mono/svc/billing/b.go'), 'svc/billing/b.go');
  assert.equal(resolve('example.com/mono/web/w.go'), 'web/w.go');
  assert.equal(resolve('example.com/mono/x.go'), 'x.go');
  assert.equal(resolve('example.com/mono/missing.go'), null);
  assert.equal(resolve('example.com/mono2/x.go'), null);
  assert.equal(resolve('golang.org/x/net/a.go'), null);
});

test('go resolver: non-root module dir', () => {
  const resolve = makeGoImportPathResolver([{ dir: 'svc', module: 'example.com/svc' }], new Set(['svc/h.go']));
  assert.equal(resolve('example.com/svc/h.go'), 'svc/h.go');
});

test('lcov: DA lines', () => {
  const resolve = (p) => (p.startsWith('/app/') ? p.slice('/app/'.length).replace(/^src\/cart\.rs$/, 'crates/api/src/cart.rs') : null);
  const cov = parseLcov(
    'TN:\nSF:/app/src/cart.rs\nDA:3,1\nDA:4,0\nDA:5,7\nLF:3\nLH:2\nend_of_record\nSF:/app/src/b.rs\nDA:1,0\nend_of_record\n',
    resolve,
  );
  const lc = cov.get('crates/api/src/cart.rs');
  assert.deepEqual([...lc.executable].sort((a, b) => a - b), [3, 4, 5]);
  assert.deepEqual([...lc.covered].sort((a, b) => a - b), [3, 5]);
  const b = cov.get('src/b.rs');
  assert.deepEqual([...b.executable], [1]);
  assert.equal(b.covered.size, 0);
});

test('lcov: registry sources dropped', () => {
  const resolve = (p) => (p.includes('/.cargo/registry/') ? null : p);
  const cov = parseLcov(
    'SF:/root/.cargo/registry/src/idx/tokio-1.0/src/lib.rs\nDA:1,5\nend_of_record\nSF:src/a.rs\nDA:2,1\nend_of_record\n',
    resolve,
  );
  assert.deepEqual([...cov.keys()], ['src/a.rs']);
});

test('lcov: duplicate DA OR', () => {
  const lc = parseLcov('SF:a.rs\nDA:7,0\nDA:7,3\nDA:8,2\nDA:8,0\nend_of_record\n', (p) => p).get('a.rs');
  assert.ok(lc.covered.has(7));
  assert.ok(lc.covered.has(8));
});

test('lcov: FN and FNDA ignored', () => {
  const lc = parseLcov(
    'SF:a.rs\nFN:39,_RNvC3toy5hello\nFNDA:1,_RNvC3toy5hello\nFNF:1\nFNH:1\nBRDA:39,0,0,1\nDA:39,0\nend_of_record\n',
    (p) => p,
  ).get('a.rs');
  assert.ok(lc.executable.has(39));
  assert.ok(!lc.covered.has(39));
});

test('lcov: repeated SF records merge by OR', () => {
  const lc = parseLcov(
    'SF:a.rs\nDA:5,0\nDA:6,0\nend_of_record\nSF:a.rs\nDA:5,2\nend_of_record\n',
    (p) => p,
  ).get('a.rs');
  assert.deepEqual([...lc.executable].sort((a, b) => a - b), [5, 6]);
  assert.deepEqual([...lc.covered], [5]);
});

test('lcov: CRLF, exponent counts and checksums', () => {
  const lc = parseLcov(
    'SF:a.rs\r\nDA:1,1e3,abc\r\nDA:2,0.0\r\nDA:3,18446744073709551615\r\nend_of_record\r\n',
    (p) => p,
  ).get('a.rs');
  assert.deepEqual([...lc.covered].sort((a, b) => a - b), [1, 3]);
  assert.ok(lc.executable.has(2));
});

test('lcov: malformed lines skipped, DA before SF ignored, end_of_record resets', () => {
  const cov = parseLcov(
    'DA:1,1\nSF:a.rs\nDA:x,1\nDA:2\nDA:3,y\nDA:0,1\nDA:-4,1\nDA:5,1\ngarbage\nend_of_record\nDA:9,1\nSF:\nDA:10,1\nend_of_record\n',
    (p) => p,
  );
  assert.deepEqual([...cov.keys()], ['a.rs']);
  const lc = cov.get('a.rs');
  assert.deepEqual([...lc.executable], [5]);
  assert.deepEqual([...lc.covered], [5]);
});

test('jvm paths: readJvmPackage reads the package line of Kotlin and Java, and the default package is the empty string', () => {
  assert.equal(readJvmPackage('package com.acme.orders\n\nclass A'), 'com.acme.orders');
  assert.equal(readJvmPackage('package com.acme.orders;\nclass A {}'), 'com.acme.orders');
  assert.equal(readJvmPackage('@file:JvmName("X")\n// c\n/* b */\n  package   com.acme.x\nfun f() {}'), 'com.acme.x');
  assert.equal(readJvmPackage('fun f() {}\n'), '');
  assert.equal(readJvmPackage(''), '');
  assert.equal(readJvmPackage(null), null);
  assert.equal(readJvmPackage(undefined), null);
  // only the first 50 lines are looked at
  assert.equal(readJvmPackage(`${'\n'.repeat(60)}package late.one\n`), '');
});

test('jvm paths: package mismatch folder', () => {
  const read = (p) => (p.includes('orders') ? 'com.acme.orders' : 'com.acme.billing');
  assert.equal(
    resolveJvmSourceByPackage('com/acme/orders/Foo.kt', ['src/main/kotlin/orders/Foo.kt', 'src/main/kotlin/billing/Foo.kt'], read),
    'src/main/kotlin/orders/Foo.kt',
  );
});

test('jvm paths: ambiguous returns null', () => {
  assert.equal(resolveJvmSourceByPackage('com/acme/Foo.kt', ['a/Foo.kt', 'b/Foo.kt'], () => 'com.acme'), null);
  assert.equal(resolveJvmSourceByPackage('com/acme/Foo.kt', ['a/Foo.kt', 'b/Foo.kt'], () => 'other'), null);
  assert.equal(resolveJvmSourceByPackage('com/acme/Foo.kt', [], () => 'com.acme'), null);
  assert.equal(resolveJvmSourceByPackage('com/acme/Foo.kt', ['a/Foo.kt'], () => null), null);
});

test('jvm paths: default package matches a report path with no directory part', () => {
  const read = (p) => (p.includes('/util/') ? '' : 'com.acme');
  assert.equal(resolveJvmSourceByPackage('NoPackage.kt', ['src/main/kotlin/util/NoPackage.kt'], read), 'src/main/kotlin/util/NoPackage.kt');
  assert.equal(resolveJvmSourceByPackage('NoPackage.kt', ['src/main/kotlin/x/NoPackage.kt'], read), null);
  assert.equal(resolveJvmSourceByPackage('com/acme/NoPackage.kt', ['src/util/NoPackage.kt'], read), null);
});

test('jvm paths: Java mismatches resolve the same way', () => {
  assert.equal(resolveJvmSourceByPackage('com/acme/Foo.java', ['x/Foo.java', 'y/Foo.java'], (p) => (p === 'y/Foo.java' ? 'com.acme' : 'z')), 'y/Foo.java');
});
