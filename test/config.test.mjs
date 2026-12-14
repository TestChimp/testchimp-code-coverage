import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, makeScope, parseCodeCoverageConfig } from '../dist/index.js';

const VALID = {
  schemaVersion: 1,
  components: [
    {
      name: 'web',
      language: 'typescript',
      framework: 'next',
      sourceRoots: ['apps/web'],
      collectors: [
        { type: 'browser', sourceMaps: { from: 'served' } },
        { type: 'node-inspector', endpoints: ['127.0.0.1:9229'], sourceMaps: { from: 'disk', dir: 'apps/web/.next' } },
      ],
    },
    { name: 'orders', language: 'java', sourceRoots: ['services/orders/src/main/java'], collectors: [{ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', classesDir: 'build/classes' }] },
    { name: 'billing', language: 'csharp', sourceRoots: ['services/billing/src'], collectors: [{ type: 'dotnet-coverage', sessionId: 's' }] },
    { name: 'ml', language: 'python', sourceRoots: ['services/ml/app'], collectors: [{ type: 'coverage-py', dataDir: '.testchimp/coverage/py/ml' }] },
  ],
};

test('valid config parses and applies defaults', () => {
  const c = parseCodeCoverageConfig(VALID);
  assert.equal(c.threshold, 50);
  assert.equal(c.useDefaultExcludes, true);
  assert.equal(c.components[2].collectors[0].mode, 'live');
  assert.equal(c.components[3].collectors[0].mode, 'deferred');
  assert.deepEqual(c.components[0].exclude, []);
});

test('containerized collector configs parse and validate constraints', () => {
  const cfg = parseCodeCoverageConfig({
    schemaVersion: 1,
    components: [
      {
        name: 'scriptservice',
        language: 'typescript',
        framework: 'express',
        sourceRoots: ['services/scriptservice'],
        pathMap: { '/app': 'services/scriptservice' },
        collectors: [
          {
            type: 'node-inspector',
            endpoints: ['127.0.0.1:9229'],
            sourceMaps: { from: 'inline' },
            pathMap: { '/app': 'services/scriptservice' },
          },
        ],
      },
      {
        name: 'featureservice',
        language: 'java',
        sourceRoots: ['services/featureservice/src/main/java'],
        collectors: [
          {
            type: 'jacoco-tcp',
            endpoint: '127.0.0.1:6301',
            container: 'compose:services/docker-compose.local-stack.yml:featureservice',
            containerClassesPath: '/app/app.jar',
            containerIncludeJars: ['feature-ingest-*.jar'],
          },
        ],
      },
      {
        name: 'billing-live',
        language: 'csharp',
        sourceRoots: ['services/billing'],
        collectors: [
          {
            type: 'dotnet-coverage',
            mode: 'live',
            sessionId: 'billing-sess',
            container: 'compose:billing',
            pathMap: { '/src': 'services/billing' },
          },
        ],
      },
      {
        name: 'billing-deferred',
        language: 'csharp',
        sourceRoots: ['services/billing2'],
        collectors: [
          {
            type: 'dotnet-coverage',
            mode: 'deferred',
            reportPath: '.testchimp/coverage/dotnet/billing/cobertura.xml',
            pathMap: { '/src': 'services/billing2' },
          },
        ],
      },
      {
        name: 'ml-py',
        language: 'python',
        sourceRoots: ['services/ml'],
        collectors: [
          {
            type: 'coverage-py',
            dataDir: '.testchimp/coverage/py/ml',
            container: 'compose:ml',
            containerDataDir: '/cov',
            reportFormat: 'xml',
            pathMap: { '/app': 'services/ml' },
          },
        ],
      },
    ],
  });
  assert.equal(cfg.components.length, 5);

  // jacoco-tcp without classesDir and without container+containerClassesPath fails
  assert.throws(
    () =>
      parseCodeCoverageConfig({
        schemaVersion: 1,
        components: [{ name: 'j', sourceRoots: ['src'], collectors: [{ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300' }] }],
      }),
    ConfigError,
  );
  // jacoco-tcp with container alone fails
  assert.throws(
    () =>
      parseCodeCoverageConfig({
        schemaVersion: 1,
        components: [{ name: 'j', sourceRoots: ['src'], collectors: [{ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', container: 'c' }] }],
      }),
    ConfigError,
  );
  // dotnet-coverage deferred without reportPath fails
  assert.throws(
    () =>
      parseCodeCoverageConfig({
        schemaVersion: 1,
        components: [{ name: 'd', sourceRoots: ['src'], collectors: [{ type: 'dotnet-coverage', mode: 'deferred' }] }],
      }),
    ConfigError,
  );
});

test('invalid configs produce readable errors', () => {
  assert.throws(() => parseCodeCoverageConfig({ schemaVersion: 2, components: [] }), ConfigError);
  assert.throws(() => parseCodeCoverageConfig({ schemaVersion: 1, components: [{ name: 'a b', sourceRoots: ['x'] }] }), /name/);
  assert.throws(
    () => parseCodeCoverageConfig({ schemaVersion: 1, components: [{ name: 'a', sourceRoots: ['x'], collectors: [{ type: 'go-cover' }] }] }),
    ConfigError,
  );
  assert.throws(
    () => parseCodeCoverageConfig({ schemaVersion: 1, components: [{ name: 'a', sourceRoots: ['x'] }, { name: 'a', sourceRoots: ['y'] }] }),
    /duplicate component/,
  );
});

test('scope: roots, default excludes, component excludes, first match wins', () => {
  const scope = makeScope([
    { name: 'web', sourceRoots: ['apps/web'], exclude: ['apps/web/scripts/**'] },
    { name: 'api', sourceRoots: ['packages/api', 'apps'] },
  ]);
  assert.equal(scope('apps/web/app/page.tsx').component.name, 'web');
  assert.equal(scope('apps/web/scripts/seed.ts'), null);
  assert.equal(scope('apps/web/app/page.test.tsx'), null);
  assert.equal(scope('apps/web/node_modules/x/index.js'), null);
  assert.equal(scope('apps/web/.next/server/app.js'), null);
  assert.equal(scope('apps/web/types/a.d.ts'), null);
  assert.equal(scope('packages/api/src/a.ts').component.name, 'api');
  assert.equal(scope('docs/readme.md'), null);
  assert.equal(scope('services/x/Foo.java'), null);
  const all = makeScope([{ name: 'repo', sourceRoots: [''] }]);
  assert.equal(all('anything/a.ts').component.name, 'repo');
});

test('config: go-cover', () => {
  const parse = (c) => parseCodeCoverageConfig({ schemaVersion: 1, components: [{ name: 'g', language: 'go', sourceRoots: ['src'], collectors: [c] }] });
  assert.throws(() => parse({ type: 'go-cover' }), /go-cover mode "live" needs "endpoint"/);
  assert.throws(() => parse({ type: 'go-cover', mode: 'deferred' }), /go-cover mode "deferred" needs "coverDir"/);
  assert.throws(() => parse({ type: 'go-cover', endpoint: '127.0.0.1:1', container: 'c' }), /go-cover "container" and "containerCoverDir" must be set together/);
  assert.throws(() => parse({ type: 'go-cover', endpoint: '127.0.0.1:1', containerCoverDir: '/cov' }), /must be set together/);
  assert.ok(parse({ type: 'go-cover', endpoint: '127.0.0.1:9000' }));
  assert.ok(parse({ type: 'go-cover', mode: 'deferred', coverDir: '.cov', container: 'c', containerCoverDir: '/cov' }));
});

test('config: rust-llvm-cov refinements', () => {
  const parse = (c) => parseCodeCoverageConfig({ schemaVersion: 1, components: [{ name: 'a', sourceRoots: ['x'], collectors: [c] }] });
  const ok = { type: 'rust-llvm-cov', endpoint: '127.0.0.1:9000', binary: 'target/debug/app' };
  assert.throws(() => parse({ ...ok, endpoint: undefined }), /rust-llvm-cov mode "live" needs "endpoint"/);
  assert.throws(() => parse({ ...ok, mode: 'deferred' }), /rust-llvm-cov mode "deferred" needs "profileDir"/);
  assert.throws(() => parse({ ...ok, binary: undefined }), /rust-llvm-cov needs "binary", or "container" together with "containerBinaryPath"/);
  assert.throws(() => parse({ ...ok, binary: undefined, container: 'c' }), /needs "binary", or "container" together with "containerBinaryPath"/);
  assert.throws(() => parse({ ...ok, containerProfileDir: '/prof' }), /rust-llvm-cov "containerProfileDir" needs "container"/);
  assert.ok(parse(ok));
  const live = parse({ type: 'rust-llvm-cov', endpoint: '127.0.0.1:9000', binary: 'b' }).components[0].collectors[0];
  assert.equal(live.mode, 'live');
  assert.ok(parse({ type: 'rust-llvm-cov', mode: 'deferred', profileDir: '.cov', container: 'c', containerBinaryPath: '/app/b', containerProfileDir: '/prof' }));
});

test('config: jacoco-tcp classesDirs accepted; neither dir nor container rejected', () => {
  const mk = (collector) => ({ schemaVersion: 1, components: [{ name: 'k', language: 'kotlin', sourceRoots: ['src/main/kotlin'], collectors: [collector] }] });
  const ok = parseCodeCoverageConfig(mk({ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', classesDirs: ['build/classes/kotlin/main', 'build/classes/java/main'] }));
  assert.deepEqual(ok.components[0].collectors[0].classesDirs, ['build/classes/kotlin/main', 'build/classes/java/main']);
  assert.doesNotThrow(() => parseCodeCoverageConfig(mk({ type: 'jacoco-tcp', endpoint: '127.0.0.1:6300', classesDir: 'build/classes' })));
  assert.doesNotThrow(() => parseCodeCoverageConfig(mk({ type: 'jacoco-tcp', endpoint: 'e:1', container: 'c', containerClassesPath: '/app/app.jar' })));
  assert.throws(() => parseCodeCoverageConfig(mk({ type: 'jacoco-tcp', endpoint: 'e:1' })), /classesDirs/);
  assert.throws(() => parseCodeCoverageConfig(mk({ type: 'jacoco-tcp', endpoint: 'e:1', classesDirs: [] })), ConfigError);
  assert.throws(() => parseCodeCoverageConfig(mk({ type: 'jacoco-tcp', endpoint: 'e:1', classesDirs: [''] })), ConfigError);
});
