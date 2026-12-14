import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectLanguage, makeScope, readRustCrates, rustPackageFor, scanSource } from '../dist/index.js';
import { assertBodyChanged, assertIdChanged, assertSame, assertSigs, sigs, unitBy } from './helpers.mjs';

const P = 'crates/api/src/handlers/cart.rs';

const FULL = `//! Crate docs.
#![allow(dead_code)]

use std::fmt;

const LIMIT: usize = 10;
static NAME: &str = "x";

struct Order;
enum Kind { A }

/// Doc comment.
#[tokio::main]
async fn main() {
    let f = |x: u32| x + 1;
    let _ = async { f(1) };
    fn nested() {}
}

fn name(a: &str, b: Vec<u8>) -> R { todo!() }

fn lifetimes<'a, T>(a: &'a str, b: &'a mut Vec<String>, c: impl Into<String>, d: Box<dyn Fn(u8) -> u8 + Send>) {}

mod api {
    fn get() {}
}

impl<T> Store<T> {
    fn put(&mut self, k: K) {}
    fn take(mut self) {}
    fn peek(&self) {}
    fn make() -> Self { todo!() }
}

impl fmt::Display for Order {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { Ok(()) }
}

impl Debug for Order {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { Ok(()) }
}

trait Repo {
    fn find(&self) -> X { todo!() }
    fn required(&self) -> X;
}

extern "C" {
    fn c_fn(x: i32) -> i32;
}

macro_rules! mk {
    ($n:ident) => { fn $n() {} };
}
mk!(generated);
`;

test('rust: free fns, inline mods, inherent and trait impls, trait defaults', async () => {
  assert.equal(detectLanguage('x.rs'), 'rust');
  assert.equal(detectLanguage('crates/api/src/main.rs'), 'rust');
  await assertSigs(P, FULL, [
    'function main()',
    'function name(&str,Vec)',
    'function lifetimes(&str,&mut Vec,impl Into,Box)',
    'function api.get()',
    'method Store.put(&mut self,K)',
    'method Store.take(self)',
    'method Store.peek(&self)',
    'method Store.make()',
    'method <Order as fmt::Display>.fmt(&self,&mut fmt::Formatter)',
    'method <Order as Debug>.fmt(&self,&mut fmt::Formatter)',
    'method Repo.find(&self)',
  ]);
  const inv = await scanSource(P, FULL);
  assert.equal(inv.language, 'rust');
  const put = await unitBy(P, FULL, 'Store.put(&mut self,K)');
  assert.equal(put.name, 'Store.put');
  // no synthetic units
  assert.ok(!inv.units.some((u) => u.kind === 'module' || u.kind === 'class-init'));
  // attributes and docs sit before the fn; the range starts at the attribute
  const main = await unitBy(P, FULL, 'main()');
  assert.equal(main.startLine, 13);
});

test('rust: attributes are in the body hash', async () => {
  const a = '#[instrument]\nfn f() {}\n';
  const b = '#[instrument(skip_all)]\nfn f() {}\n';
  await assertBodyChanged('src/lib.rs', a, b, 'f()');
});

test('rust: tests excluded', async () => {
  const src = `
fn real() {}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn t() {}
    fn helper() {}
}

#[test]
fn u() {}

#[tokio::test]
async fn v() {}

#[cfg(all(test, feature = "x"))]
mod more { fn m() {} }

#[cfg(not(test))]
fn p() {}

#[cfg(any(test, debug_assertions))]
fn maybe() {}

#[cfg(test)]
impl Foo { fn only_in_tests(&self) {} }

/// documented
#[test]
#[should_panic]
fn w() {}

macro_rules! mk {
    ($n:ident) => { fn $n() {} };
}
mk!(generated);

trait T {
    fn required(&self) -> u8;
    fn default_one(&self) -> u8 { 1 }
}
`;
  assert.deepEqual(await sigs('src/lib.rs', src), [
    'function real()',
    'function p()',
    'function maybe()',
    'method T.default_one(&self)',
  ]);

  // build.rs, tests/, benches/, examples/ and target/ are out of scope for Rust files
  const scope = makeScope([{ name: 'api', sourceRoots: ['.'] }]);
  for (const p of [
    'build.rs',
    'crates/api/build.rs',
    'tests/it.rs',
    'crates/api/tests/common/mod.rs',
    'benches/b.rs',
    'crates/api/examples/demo.rs',
    'target/debug/build/x/out.rs',
  ]) {
    assert.equal(scope(p), null, `${p} should be out of scope`);
  }
  assert.ok(scope('src/main.rs'));
  assert.ok(scope('crates/api/src/handlers/build.rs.rs'));
  assert.ok(scope('src/rebuild.rs'));
});

test('rust: default excludes apply to .rs files only', () => {
  const scope = makeScope([{ name: 'app', sourceRoots: ['.'] }]);
  // examples/, benches/ and target/ are ordinary directory names in other languages
  for (const p of [
    'src/main/java/com/acme/examples/Demo.java',
    'src/examples/demo.ts',
    'app/examples/sample.py',
    'src/benches/Bench.java',
    'src/features/benches/list.ts',
    'app/benches/seed.py',
    'src/main/java/com/acme/target/Target.java',
    'src/target/goal.ts',
    'app/target/model.py',
    'src/main/java/com/acme/build.rs.Helper.java',
  ]) {
    assert.ok(scope(p), `${p} should stay in scope`);
  }
});

test('rust: stability', async () => {
  const a = `
fn a(x: &str) -> usize {
    let f = |y: usize| y + 1;
    f(x.len()) // trailing
}
`;
  const reflowed = `
fn a(
    x: &str,
) -> usize {
    // comment edit
    let f = |y: usize| y + 1;
    f(
        x.len(),
    )
}
`;
  await assertSame('src/lib.rs', a, reflowed, 'a(&str)');
  const changed = a.replace('y + 1', 'y + 2');
  await assertBodyChanged('src/lib.rs', a, changed, 'a(&str)');
  const owned = a.replace('x: &str', 'x: String');
  await assertIdChanged('src/lib.rs', a, 'a(&str)', owned, 'a(String)');
  // a generic argument change keeps the identity (generic arguments are erased)
  const g1 = await unitBy('src/lib.rs', 'fn g(v: Vec<String>) {}\n', 'g(Vec)');
  const g2 = await unitBy('src/lib.rs', 'fn g(v: Vec<u8>) {}\n', 'g(Vec)');
  assert.equal(g1.functionId, g2.functionId);
  // trait generic arguments stay in the qualifier, so impls of one trait are distinct ids, no #2
  const dup = `
impl From<u8> for A { fn from(x: u8) -> A { A } }
impl From<u16> for A { fn from(x: u16) -> A { A } }
impl<'a> Wrap<'a, Vec<u8>> for A { fn w(&self) {} }
`;
  assert.deepEqual(await sigs('src/lib.rs', dup), [
    'method <A as From<u8>>.from(u8)',
    'method <A as From<u16>>.from(u16)',
    'method <A as Wrap<Vec<u8>>>.w(&self)',
  ]);
  // the Self type still erases generics: inherent impls on different concrete generics collapse
  assert.deepEqual(await sigs('src/lib.rs', 'impl Foo<u8> { fn f(&self) {} }\nimpl Foo<u16> { fn f(&self) {} }\n'), [
    'method Foo.f(&self)',
    'method Foo.f(&self)#2',
  ]);
});

test('rust: package', () => {
  const crates = [{ dir: 'crates/api', name: 'shop-api' }];
  assert.equal(rustPackageFor('crates/api/src/handlers/cart.rs', crates), 'shop_api::handlers::cart');
  assert.equal(rustPackageFor('crates/api/src/lib.rs', crates), 'shop_api');
  assert.equal(rustPackageFor('crates/api/src/main.rs', crates), 'shop_api');
  assert.equal(rustPackageFor('crates/api/src/handlers/mod.rs', crates), 'shop_api::handlers');
  assert.equal(rustPackageFor('crates/api/src/handlers/orders/mod.rs', crates), 'shop_api::handlers::orders');
  assert.equal(rustPackageFor('crates/api/src/bin/tool.rs', crates), 'shop_api::bin::tool');
  assert.equal(rustPackageFor('crates/api/src/util/main.rs', crates), 'shop_api::util::main');
  assert.equal(rustPackageFor('crates/other/src/a.rs', crates), null);
  assert.equal(rustPackageFor('crates/apix/src/a.rs', crates), null);
  const nested = [
    { dir: '', name: 'root-crate' },
    { dir: 'crates/api', name: 'shop-api' },
    { dir: 'crates/api/macros', name: 'api_macros' },
  ];
  assert.equal(rustPackageFor('src/lib.rs', nested), 'root_crate');
  assert.equal(rustPackageFor('src/a/b.rs', nested), 'root_crate::a::b');
  assert.equal(rustPackageFor('crates/api/macros/src/lib.rs', nested), 'api_macros');
  assert.equal(rustPackageFor('crates/api/src/x.rs', nested), 'shop_api::x');
});

test('rust: readRustCrates', () => {
  const files = {
    'Cargo.toml': '[workspace]\nmembers = ["crates/*"]\n',
    'crates/api/Cargo.toml': '# api\n[package]\nname = "shop-api"\nversion = "0.1.0"\n\n[dependencies]\nname = "not-this"\n',
    'crates/core/Cargo.toml': "[package]\nversion = '1'\nname = 'shop-core' # core\n",
    'crates/dot/Cargo.toml': '[package]\r\nname="a-b-c"\r\n',
    'crates/noname/Cargo.toml': '[package]\nversion = "1"\n[dependencies]\nname = "x"\n',
    'crates/api/src/lib.rs': '',
    'docs/Cargo.toml.bak': '[package]\nname = "nope"\n',
  };
  const crates = readRustCrates(Object.keys(files), (p) => files[p] ?? null);
  assert.deepEqual(
    [...crates].sort((a, b) => a.dir.localeCompare(b.dir)),
    [
      { dir: 'crates/api', name: 'shop-api' },
      { dir: 'crates/core', name: 'shop-core' },
      { dir: 'crates/dot', name: 'a-b-c' },
    ],
  );
  assert.deepEqual(readRustCrates(['Cargo.toml'], () => null), []);
});

test('rust: inventory sets crate packages from Cargo.toml blobs', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { dirname, join } = await import('node:path');
  const { GitRepo, inventoryAtCommit } = await import('../dist/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'cc-rust-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    const put = (p, c) => {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    };
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    put('Cargo.toml', '[workspace]\nmembers = ["crates/api"]\n');
    put('crates/api/Cargo.toml', '[package]\nname = "shop-api"\nversion = "0.1.0"\n');
    put('crates/api/src/main.rs', 'fn main() {}\n');
    put('crates/api/src/handlers/cart.rs', 'pub fn add() {}\n');
    put('crates/api/build.rs', 'fn main() {}\n');
    put('crates/api/tests/it.rs', '#[test]\nfn it() {}\n');
    put('crates/api/examples/demo.rs', 'fn main() {}\n');
    put('crates/api/target/debug/gen.rs', 'fn g() {}\n');
    put('tools/stray.rs', 'fn stray() {}\n');
    put('crates/api/examples/Demo.java', 'class Demo { void run() {} }\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    const files = await inventoryAtCommit(new GitRepo(dir), git('rev-parse', 'HEAD'), {
      scope: makeScope([{ name: 'rust', sourceRoots: ['.'] }]),
    });
    const pkg = (p) => files.get(p)?.units[0]?.packageName;
    assert.equal(pkg('crates/api/src/main.rs'), 'shop_api');
    assert.equal(pkg('crates/api/src/handlers/cart.rs'), 'shop_api::handlers::cart');
    assert.equal(files.get('tools/stray.rs')?.units[0]?.packageName ?? null, null);
    for (const p of ['crates/api/build.rs', 'crates/api/tests/it.rs', 'crates/api/examples/demo.rs', 'crates/api/target/debug/gen.rs']) {
      assert.ok(!files.has(p), `${p} should be excluded`);
    }
    assert.ok(files.has('crates/api/examples/Demo.java'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rust: reordering trait impls that differ only by trait generic args keeps ids and bodies', async () => {
  const one = 'impl AsRef<str> for A { fn as_ref(&self) -> &str { "s" } }\n';
  const two = 'impl AsRef<[u8]> for A { fn as_ref(&self) -> &[u8] { b"b" } }\n';
  const map = async (src) => {
    const inv = await scanSource('src/lib.rs', src);
    return Object.fromEntries(inv.units.map((u) => [u.functionId, u.bodyHash]));
  };
  const ab = await map(one + two);
  const ba = await map(two + one);
  assert.equal(Object.keys(ab).length, 2);
  assert.deepEqual(ab, ba);
  assert.deepEqual(await sigs('src/lib.rs', one + two), [
    'method <A as AsRef<str>>.as_ref(&self)',
    'method <A as AsRef<[u8]>>.as_ref(&self)',
  ]);
});
