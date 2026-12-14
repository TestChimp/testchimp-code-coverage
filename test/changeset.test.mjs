import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { GitRepo, MemoryInventoryCache, computeChangeSet, inventoryAtCommit, makeScope } from '../dist/index.js';

const components = [
  { name: 'web', sourceRoots: ['apps/web'] },
  { name: 'orders', sourceRoots: ['services/orders/src/main/java'] },
];

let dir;
let repo;

function git(...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}
function put(path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content);
}
function commit(message) {
  git('add', '-A');
  git('commit', '-q', '-m', message);
  return git('rev-parse', 'HEAD');
}

const CHECKOUT = `export async function placeOrder(cartId: string) {
  const cart = await db.cart.find(cartId);
  return db.order.create({ cart });
}
export function applyCoupon(code: string) { return code.trim(); }
export function untouched() { return 1; }
`;
const JAVA = `package com.acme.orders;
public class OrderService {
  public void refund(String id, long cents) { repo.refund(id, cents); }
  public void cancel(String id) { repo.cancel(id); }
}
`;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'tc-cov-'));
  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  repo = new GitRepo(dir);
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe('release change set', () => {
  let r1;
  let r2;

  test('first release: every function counts as changed', async () => {
    put('apps/web/package.json', JSON.stringify({ name: '@acme/web' }));
    put('apps/web/app/checkout/actions.ts', CHECKOUT);
    put('apps/web/app/checkout/actions.test.ts', 'export function testHelper() {}');
    put('apps/web/node_modules/lib/index.js', 'export function vendored() {}');
    put('services/orders/src/main/java/com/acme/orders/OrderService.java', JAVA);
    put('README.md', '# hi');
    r1 = commit('r1');

    const cs = await computeChangeSet({ repo, headSha: r1, priorSha: null, components });
    assert.equal(cs.firstRelease, true);
    assert.equal(cs.changed.every((c) => c.changeKind === 'NEW'), true);
    const sigs = cs.changed.map((c) => `${c.componentName}:${c.signature}`).sort();
    assert.deepEqual(sigs, [
      'orders:OrderService.cancel(String)',
      'orders:OrderService.refund(String,long)',
      'web:applyCoupon(code: string)',
      'web:placeOrder(cartId: string)',
      'web:untouched()',
    ]);
    const place = cs.changed.find((c) => c.signature.startsWith('placeOrder'));
    assert.equal(place.packageName, '@acme/web');
    assert.equal(place.path, 'apps/web/app/checkout/actions.ts');
    assert.equal(place.startLine, 1);
    assert.equal(place.endLine, 4);
    assert.equal(place.executableLineCount, 4);
    assert.equal(cs.changed.find((c) => c.name === 'OrderService.cancel').packageName, 'com.acme.orders');
    assert.equal(cs.deleted.length, 0);
  });

  test('second release: only modified, new and deleted functions are reported', async () => {
    put(
      'apps/web/app/checkout/actions.ts',
      CHECKOUT.replace('code.trim()', 'code.trim().toUpperCase()') + 'export function brandNew() { return 2; }\n',
    );
    put('services/orders/src/main/java/com/acme/orders/OrderService.java', JAVA.replace('  public void cancel(String id) { repo.cancel(id); }\n', ''));
    put('apps/web/app/other.ts', 'export const x = () => 1;\n');
    r2 = commit('r2');

    const cs = await computeChangeSet({ repo, headSha: r2, priorSha: r1, components });
    assert.equal(cs.firstRelease, false);
    const by = Object.fromEntries(cs.changed.map((c) => [c.signature, c.changeKind]));
    assert.deepEqual(by, {
      'applyCoupon(code: string)': 'MODIFIED',
      'brandNew()': 'NEW',
      'x()': 'NEW',
    });
    const modified = cs.changed.find((c) => c.signature.startsWith('applyCoupon'));
    assert.notEqual(modified.bodyHashPrior, modified.bodyHashHead);
    assert.deepEqual(cs.deleted.map((d) => d.signature), ['OrderService.cancel(String)']);
    assert.ok(!cs.changed.some((c) => c.signature.startsWith('untouched')));
  });

  test('moved file with identical body is MOVED, not NEW + DELETED', async () => {
    mkdirSync(join(dir, 'apps/web/lib'), { recursive: true });
    git('mv', 'apps/web/app/other.ts', 'apps/web/lib/other.ts');
    const r3 = commit('move');
    const cs = await computeChangeSet({ repo, headSha: r3, priorSha: r2, components });
    assert.deepEqual(cs.changed.map((c) => [c.signature, c.changeKind]), [['x()', 'MOVED']]);
    assert.ok(cs.changed[0].linkedFunctionId);
    assert.equal(cs.deleted.length, 0);
  });

  test('changed parameter type is SIGNATURE_CHANGED and links the old identity', async () => {
    put('apps/web/app/checkout/actions.ts', fs(CHECKOUT).replace('cartId: string', 'cartId: number'));
    const r4 = commit('sig');
    const prior = git('rev-parse', 'HEAD~1');
    const cs = await computeChangeSet({ repo, headSha: r4, priorSha: prior, components });
    const c = cs.changed.find((x) => x.name === 'placeOrder');
    assert.equal(c.changeKind, 'SIGNATURE_CHANGED');
    assert.ok(c.linkedFunctionId);
    assert.equal(cs.deleted.some((d) => d.name === 'placeOrder'), false);
  });

  test('a release with no code changes has an empty change set', async () => {
    put('README.md', '# changed');
    const r5 = commit('docs only');
    const cs = await computeChangeSet({ repo, headSha: r5, priorSha: git('rev-parse', 'HEAD~1'), components });
    assert.equal(cs.changed.length, 0);
    assert.equal(cs.stats.headFiles, 0);
  });
});

function fs(s) {
  return s;
}

describe('git layer', () => {
  test('lsTree, diff and readBlobs read git objects, not the working tree', async () => {
    put('apps/web/dirty.ts', 'export function dirty() {}');
    const head = git('rev-parse', 'HEAD');
    const tree = await repo.lsTree(head);
    assert.ok(!tree.has('apps/web/dirty.ts'));
    assert.equal(await repo.isDirty(['apps/web']), true);
    const files = await inventoryAtCommit(repo, head, {
      scope: makeScope(components),
      cache: new MemoryInventoryCache(),
    });
    assert.ok(![...files.keys()].some((p) => p.includes('dirty')));
    rmSync(join(dir, 'apps/web/dirty.ts'));
    assert.equal(await repo.isDirty(['apps/web']), false);
  });

  test('a file whose scan overflows the stack degrades to zero units and a warning, not an aborted scan', async () => {
    const deep = 'export function deep() { return ' + '['.repeat(30000) + ']'.repeat(30000) + '; }\n';
    put('apps/web/deep.ts', deep);
    put('apps/web/fine.ts', 'export function fine() {}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'deep file');
    const head = git('rev-parse', 'HEAD');
    const warnings = [];
    const orig = console.warn;
    console.warn = (...a) => warnings.push(a.join(' '));
    let files;
    try {
      files = await inventoryAtCommit(repo, head, { scope: makeScope(components), cache: new MemoryInventoryCache() });
    } finally {
      console.warn = orig;
    }
    assert.equal(files.get('apps/web/deep.ts').units.length, 0);
    assert.equal(files.get('apps/web/fine.ts').units.length, 1);
    assert.equal(warnings.filter((w) => w.includes('apps/web/deep.ts')).length, 1, JSON.stringify(warnings));
    git('reset', '-q', '--hard', 'HEAD~1');
  });

  test('missing commits are reported, not thrown', async () => {
    assert.equal(await repo.hasCommit('0'.repeat(40)), false);
    assert.equal(await repo.resolveCommit('no-such-ref'), null);
  });

  test('the inventory cache is keyed by blob, so unchanged files are not rescanned', async () => {
    const cache = new MemoryInventoryCache();
    const head = git('rev-parse', 'HEAD');
    const a = await inventoryAtCommit(repo, head, { scope: makeScope(components), cache });
    const b = await inventoryAtCommit(repo, head, { scope: makeScope(components), cache });
    assert.deepEqual([...a.keys()], [...b.keys()]);
    for (const [p, f] of a) assert.deepEqual(f.units, b.get(p).units);
  });
});
