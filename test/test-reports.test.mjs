import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyFunctionHits,
  freshReportFiles,
  jacocoXmlSourcePaths,
  makeGoImportPathResolver,
  mergeFunctionHits,
  parseCodeCoverageConfig,
  parseIstanbulJson,
  parseLcovReport,
  readGoModules,
  readTestReport,
} from '../dist/index.js';

test('testReports is accepted and collectors stay the E2E list', () => {
  const c = parseCodeCoverageConfig({
    schemaVersion: 1,
    components: [
      {
        name: 'api',
        sourceRoots: ['src'],
        collectors: [{ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', classesDir: 'build/classes' }],
        testReports: [
          {
            layers: ['unit', 'integration'],
            format: 'jacoco-exec',
            path: 'build/jacoco/test.exec',
            classesDirs: ['build/classes/java/main'],
          },
        ],
      },
    ],
  });
  assert.equal(c.components[0].testReports[0].format, 'jacoco-exec');
  assert.equal(c.components[0].collectors[0].type, 'jacoco-tcp');
});

test('jacoco-exec without classesDirs is rejected', () => {
  assert.throws(() => parseCodeCoverageConfig({
    schemaVersion: 1,
    components: [{
      name: 'api',
      sourceRoots: ['src'],
      testReports: [{ layers: ['unit'], format: 'jacoco-exec', path: 'test.exec' }],
    }],
  }));
});

test('an imported arrow with zero function hits is not covered', () => {
  const report = parseLcovReport(
    ['SF:src/a.ts', 'FN:2,unused', 'FNDA:0,unused', 'DA:2,1', 'DA:3,1', 'end_of_record'].join('\n'),
    (p) => p,
  );
  applyFunctionHits(report.coverage, report.functionHits, new Map([['src/a.ts', [{ startLine: 2, endLine: 3 }]]]));
  assert.equal(report.coverage.get('src/a.ts').covered.has(2), false);
  assert.equal(report.coverage.get('src/a.ts').covered.has(3), false);
});

test('function hits from two reports keep the call, not the earlier zero', () => {
  const hits = mergeFunctionHits(
    new Map([['src/a.ts', [{ name: 'unused', line: 2, hits: 0 }]]]),
    new Map([['src/a.ts', [{ name: 'unused', line: 2, hits: 3 }]]]),
  );
  assert.equal(hits.get('src/a.ts')[0].hits, 3);
});

test('jacoco xml source paths use the package name', () => {
  const paths = jacocoXmlSourcePaths('<package name="com/acme"><sourcefile name="Foo.java"></sourcefile></package>');
  assert.deepEqual(paths, ['com/acme/Foo.java']);
});

test('testReports accepts coverage-py-json, cobertura and go-coverprofile', () => {
  for (const format of ['coverage-py-json', 'cobertura', 'go-coverprofile']) {
    const c = parseCodeCoverageConfig({
      schemaVersion: 1,
      components: [{
        name: 'api',
        sourceRoots: ['src'],
        testReports: [{ layers: ['unit'], format, path: 'coverage.out' }],
      }],
    });
    assert.equal(c.components[0].testReports[0].format, format);
  }
});

test('freshReportFiles finds a Coverlet report under a results directory and a ** glob', () => {
  const root = mkdtempSync(join(tmpdir(), 'tc-reports-'));
  const nested = join(root, 'TestResults', 'guid');
  mkdirSync(nested, { recursive: true });
  const report = join(nested, 'coverage.cobertura.xml');
  writeFileSync(report, '<coverage/>');
  const startedAt = Date.now() - 1000;
  assert.deepEqual(freshReportFiles(root, 'TestResults', startedAt, 'cobertura'), [report]);
  assert.deepEqual(freshReportFiles(root, 'TestResults/**/coverage.cobertura.xml', startedAt), [report]);
});

test('Go, Python JSON and Cobertura reports join to repo paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tc-join-'));
  mkdirSync(join(root, 'svc'), { recursive: true });
  writeFileSync(join(root, 'go.mod'), 'module example.com/svc\n');
  const goFile = join(root, 'cover.out');
  writeFileSync(goFile, 'mode: set\nexample.com/svc/svc/main.go:3.1,4.2 1 1\n');
  const mods = readGoModules(['go.mod'], () => 'module example.com/svc\n');
  const goResolve = makeGoImportPathResolver(mods, new Set(['svc/main.go']));
  const go = await readTestReport(root, { layers: ['unit'], format: 'go-coverprofile', path: 'cover.out' }, [goFile], (p) => goResolve(p), ['svc']);
  assert.equal(go.coverage.get('svc/main.go')?.covered.has(3), true);

  const pyFile = join(root, 'coverage.json');
  writeFileSync(pyFile, JSON.stringify({ files: { 'app.py': { executed_lines: [2], missing_lines: [3] } } }));
  const py = await readTestReport(root, { layers: ['unit'], format: 'coverage-py-json', path: 'coverage.json' }, [pyFile], (p) => p, ['.']);
  assert.equal(py.coverage.get('app.py')?.covered.has(2), true);
  assert.equal(py.coverage.get('app.py')?.covered.has(3), false);

  const xmlFile = join(root, 'coverage.cobertura.xml');
  writeFileSync(xmlFile, '<coverage><packages><package><classes><class filename="src/App.cs"><lines><line number="4" hits="1"/></lines></class></classes></package></packages></coverage>');
  const cs = await readTestReport(root, { layers: ['unit'], format: 'cobertura', path: 'coverage.cobertura.xml' }, [xmlFile], (p) => p, ['src']);
  assert.equal(cs.coverage.get('src/App.cs')?.covered.has(4), true);
});

test('istanbul line hits follow statement counts', () => {
  const parsed = parseIstanbulJson({
    'src/a.ts': {
      path: 'src/a.ts',
      statementMap: { 0: { start: { line: 4 } }, 1: { start: { line: 5 } } },
      s: { 0: 1, 1: 0 },
      fnMap: { 0: { name: 'run', decl: { start: { line: 4 } } } },
      f: { 0: 1 },
    },
  }, (p) => p);
  assert.equal(parsed.coverage.get('src/a.ts').covered.has(4), true);
  assert.equal(parsed.coverage.get('src/a.ts').covered.has(5), false);
  assert.equal(parsed.functionHits.get('src/a.ts')[0].hits, 1);
});
