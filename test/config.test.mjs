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
  assert.equal(c.components[3].collectors[0].mode, 'deferred');
  assert.deepEqual(c.components[0].exclude, []);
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
