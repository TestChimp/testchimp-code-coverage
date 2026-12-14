import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { RustCrate } from '../coverage/rustcrates.js';
import { allKids, kids, type Classification, type Ctx, type LangSpec, type UnitSpec } from '../engine.js';

/**
 * Rust. Extends plans/code-coverage.md §3 (AwareRepo).
 *
 * | Construct                                                          | Signature                                              |
 * |--------------------------------------------------------------------|--------------------------------------------------------|
 * | `fn name(a: &str, b: Vec<u8>) -> R`                                | `name(&str,Vec)`                                       |
 * | inline `mod api { fn get() {} }`                                   | `api.get()`                                            |
 * | `impl<T> Store<T> { fn put(&mut self, k: K) }`                     | `Store.put(&mut self,K)`                               |
 * | `impl fmt::Display for Order { fn fmt(&self, f: &mut Formatter) }` | `<Order as fmt::Display>.fmt(&self,&mut Formatter)`    |
 * | `trait Repo { fn find(&self) -> X { … } }` (default body)          | `Repo.find(&self)`                                     |
 * | trait fn without a body, `macro_rules!`, `const`, `static`, `struct`, `enum`, `use`, `extern` | not units          |
 * | closures, `async` blocks, nested `fn` items                        | roll into the enclosing unit                           |
 * | `#[cfg(test)] mod …`, a fn with `#[test]` or `#[<path>::test]`     | excluded                                               |
 *
 * - Params: `self` renders as `self`, `&self` or `&mut self` (`mut self` and `self: T` become
 *   `self`). Other params are types only: lifetimes removed, generic arguments erased (`Vec<String>`
 *   -> `Vec`, `impl Into<String>` -> `impl Into`), whitespace removed except one space between two
 *   word tokens (`&mut T`, `impl Into`, `dyn Fn`).
 * - Impl qualifier: the `type` field with generics and lifetimes erased; a trait impl is
 *   `<Type as Trait<Args>>`, where the trait path keeps its generic arguments (lifetimes removed), so
 *   `AsRef<str>` and `AsRef<[u8]>` impls stay distinct under reordering. The Self type still erases
 *   generics: inherent impls on different concrete generics (`impl Foo<u8>` and `impl Foo<u16>`)
 *   collapse and take `#2` by source order (by design, matches the brief row `impl<T> Store<T>`).
 * - Attributes on the item (`#[tokio::main]`, `#[instrument]`) are previous siblings in the tree;
 *   they are part of the unit's body hash and range.
 * - No synthetic units: Rust has no `<module>` or `<class-init>`.
 * - Test code: a `#[cfg(test)]` item (`cfg(all(test, …))` too, never `not(test)` or `any(…)`), and a
 *   fn with `#[test]`, `#[tokio::test]`, `#[rstest]` and similar, yield no units.
 * - Macro-generated fns are `token_tree` content, not `function_item`s, so they are not units
 *   (their coverage lines point at the `macro_rules!` body).
 * - Package: the crate name from the nearest `Cargo.toml` plus the module path; see
 *   `rustPackageFor`. Set by the inventory, not the scanner.
 */

const WORD = /\w/;

/** Type text: lifetimes and generic arguments erased, whitespace removed except between two word tokens. */
export function renderRustType(n: Node | null, keepArgs = false): string {
  if (!n) return '?';
  const toks: string[] = [];
  const visit = (x: Node) => {
    if (x.type === 'line_comment' || x.type === 'block_comment' || x.type === 'lifetime') return;
    if (keepArgs && x.type === 'type_arguments') {
      // lifetimes dropped, so their commas go too
      toks.push('<');
      kids(x)
        .filter((c) => c.type !== 'lifetime' && c.type !== 'line_comment' && c.type !== 'block_comment')
        .forEach((c, i) => {
          if (i) toks.push(',');
          visit(c);
        });
      toks.push('>');
      return;
    }
    if (!keepArgs && x.type === 'generic_type') {
      const t = x.childForFieldName('type');
      if (t) visit(t);
      return;
    }
    if (x.childCount === 0) {
      const t = x.text.trim();
      if (t) toks.push(t);
      return;
    }
    for (const c of allKids(x)) visit(c);
  };
  visit(n);
  let out = '';
  for (const t of toks) {
    if (out && WORD.test(out[out.length - 1]) && WORD.test(t[0])) out += ' ';
    out += t;
  }
  return out;
}

function renderSelf(p: Node): string {
  const parts = allKids(p).map((c) => c.type);
  if (!parts.includes('&')) return 'self';
  return parts.includes('mutable_specifier') ? '&mut self' : '&self';
}

function renderParams(list: Node | null): string {
  const out: string[] = [];
  for (const p of kids(list)) {
    if (p.type === 'self_parameter') out.push(renderSelf(p));
    else if (p.type === 'parameter') {
      // `self: Box<Self>` is a parameter whose pattern is `self`.
      if (p.childForFieldName('pattern')?.type === 'self') out.push('self');
      else out.push(renderRustType(p.childForFieldName('type')));
    } else if (p.type === 'variadic_parameter') out.push('...');
  }
  return out.join(',');
}

/** The item's attribute_item previous siblings (comments between them are skipped), nearest last. */
function attributesOf(node: Node): Node[] {
  const out: Node[] = [];
  let s = node.previousSibling;
  while (s && (s.type === 'attribute_item' || s.type === 'line_comment' || s.type === 'block_comment')) {
    if (s.type === 'attribute_item') out.unshift(s);
    s = s.previousSibling;
  }
  return out;
}

/** `test` as a direct token of a `cfg(...)` argument list, or inside `all(...)`; never inside `not(...)` or `any(...)`. */
function cfgIsTest(tokenTree: Node | null): boolean {
  const items = allKids(tokenTree ?? ({ childCount: 0 } as unknown as Node));
  for (let i = 0; i < items.length; i++) {
    const c = items[i];
    if (c.type !== 'identifier') continue;
    const next = items[i + 1];
    if (c.text === 'test' && next?.type !== 'token_tree') return true;
    if (c.text === 'all' && next?.type === 'token_tree' && cfgIsTest(next)) return true;
  }
  return false;
}

const TEST_ATTRS = new Set(['test', 'rstest']);

function attributeMarksTest(attrItem: Node): boolean {
  const attr = kids(attrItem).find((c) => c.type === 'attribute');
  if (!attr) return false;
  const head = kids(attr)[0];
  if (!head) return false;
  if (head.type === 'identifier') {
    if (TEST_ATTRS.has(head.text)) return true;
    return head.text === 'cfg' && cfgIsTest(attr.childForFieldName('arguments'));
  }
  if (head.type === 'scoped_identifier') return TEST_ATTRS.has(head.childForFieldName('name')?.text ?? '');
  return false;
}

function isTestItem(node: Node): boolean {
  return attributesOf(node).some(attributeMarksTest);
}

function fnUnit(node: Node, kind: 'function' | 'method'): UnitSpec {
  return {
    name: node.childForFieldName('name')?.text ?? '<fn>',
    params: renderParams(node.childForFieldName('parameters')),
    kind,
    hashNodes: [...attributesOf(node), node],
  };
}

/** A fn directly inside an `impl` or `trait` body. */
function isAssociated(fn: Node): boolean {
  const owner = fn.parent?.parent;
  return owner?.type === 'impl_item' || owner?.type === 'trait_item';
}

function classify(node: Node, _ctx: Ctx): Classification | null {
  switch (node.type) {
    case 'function_item': {
      if (isTestItem(node)) return { t: 'exclude' };
      if (!node.childForFieldName('body')) return { t: 'exclude' };
      return { t: 'units', units: [fnUnit(node, isAssociated(node) ? 'method' : 'function')] };
    }
    case 'mod_item': {
      const body = node.childForFieldName('body');
      if (!body || isTestItem(node)) return { t: 'exclude' };
      return {
        t: 'container',
        ckind: 'object',
        name: node.childForFieldName('name')?.text ?? '<mod>',
        outerNode: node,
        bodyNode: body,
      };
    }
    case 'impl_item': {
      const body = node.childForFieldName('body');
      if (!body || isTestItem(node)) return { t: 'exclude' };
      const type = renderRustType(node.childForFieldName('type'));
      const trait = node.childForFieldName('trait');
      return {
        t: 'container',
        ckind: 'object',
        name: trait ? `<${type} as ${renderRustType(trait, true)}>` : type,
        outerNode: node,
        bodyNode: body,
      };
    }
    case 'trait_item': {
      const body = node.childForFieldName('body');
      if (!body || isTestItem(node)) return { t: 'exclude' };
      return {
        t: 'container',
        ckind: 'object',
        name: node.childForFieldName('name')?.text ?? '<trait>',
        outerNode: node,
        bodyNode: body,
      };
    }
    case 'function_signature_item':
    case 'foreign_mod_item':
    case 'macro_definition':
    case 'macro_invocation':
    case 'const_item':
    case 'static_item':
    case 'struct_item':
    case 'enum_item':
    case 'union_item':
    case 'type_item':
    case 'use_declaration':
    case 'extern_crate_declaration':
    case 'attribute_item':
    case 'inner_attribute_item':
      return { t: 'skip' };
    default:
      return null;
  }
}

export const rustSpec: LangSpec = {
  commentTypes: new Set(['line_comment', 'block_comment']),
  functionLike: new Set(['closure_expression']),
  stringTypes: new Set(['string_literal', 'raw_string_literal', 'char_literal']),
  classify,
  // Rust has no `<module>` unit: top-level statements never make one.
  isTrivialStatement: () => true,
};

/**
 * Rust module path of the file at `path` (repo-relative POSIX): the crate name (`-` replaced by
 * `_`) of the `Cargo.toml` whose directory is the longest prefix of the file's directory, then `::`
 * and the module path of the file under `<crate>/src/`. `lib.rs` and `main.rs` directly under `src/`
 * are the crate root, and `x/mod.rs` is `x`. Null when no crate is at or above the file; a file
 * outside `src/` gets the crate name alone.
 */
export function rustPackageFor(path: string, crates: RustCrate[]): string | null {
  const d = posix.dirname(path);
  const dir = d === '.' ? '' : d;
  let best: RustCrate | null = null;
  for (const c of crates) {
    const under = c.dir === '' || dir === c.dir || dir.startsWith(`${c.dir}/`);
    if (under && (!best || c.dir.length > best.dir.length)) best = c;
  }
  if (!best) return null;
  const crate = best.name.replace(/-/g, '_');
  const rel = best.dir === '' ? path : path.slice(best.dir.length + 1);
  if (!rel.startsWith('src/')) return crate;
  const segs = rel.slice('src/'.length).replace(/\.rs$/, '').split('/');
  if (segs.length === 1 && (segs[0] === 'lib' || segs[0] === 'main')) return crate;
  if (segs[segs.length - 1] === 'mod') segs.pop();
  return [crate, ...segs].join('::');
}
