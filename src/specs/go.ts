import { posix } from 'node:path';
import type { Node } from 'web-tree-sitter';
import type { GoModule } from '../coverage/goprofile.js';
import { allKids, kids, type Classification, type Ctx, type LangSpec, type UnitSpec } from '../engine.js';

/**
 * Go. Extends plans/code-coverage.md §3 (AwareRepo).
 *
 * | Construct                                                            | Signature                                           |
 * |----------------------------------------------------------------------|-----------------------------------------------------|
 * | `func Name(a, b int, opts ...Opt) error`                             | `Name(int,int,...Opt)`                              |
 * | `func (s *Server[T]) Handle(w http.ResponseWriter, r *http.Request)` | `Server.Handle(http.ResponseWriter,*http.Request)`  |
 * | `func init()` (repeatable)                                           | `init()`, then `init()#2`, … by source order        |
 * | package-level `var X = func(ctx context.Context) {}`                 | `X(context.Context)`, kind `function`               |
 * | package-level `var` with any other initializer                       | rolls into `<module>`                               |
 * | `const`, `type`, `import`, interface method specs                    | not units                                           |
 * | func literals, goroutine closures, `defer func(){}`                  | roll into the enclosing unit                        |
 *
 * - Params: types only, one entry per declared name (one for an unnamed param). Whitespace is
 *   removed, except one space between two word tokens (`chan int`, `<-chan int`); `*`, `[]`,
 *   `map[K]V` and `chan` text are kept. Each `generic_type` becomes its `type` field text
 *   (`Set[string]` -> `Set`, `pkg.Set[string]` -> `pkg.Set`). Type parameter lists are excluded.
 * - Receiver: the receiver's base type name with `*` and type arguments removed.
 * - Package: the Go import path (module path of the nearest `go.mod` at or above the file plus the
 *   file's directory relative to it); see `goPackageFor`. Set by the inventory, not the scanner.
 * - Generated files (`// Code generated … DO NOT EDIT.` before the package clause) yield no units;
 *   see `isGeneratedGo` in scan.ts.
 */

const WORD = /\w/;

/** Type text: generics erased, whitespace removed except between two word tokens. */
export function renderGoType(n: Node | null): string {
  if (!n) return '?';
  const toks: string[] = [];
  const visit = (x: Node) => {
    if (x.type === 'comment') return;
    if (x.type === 'generic_type') {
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

function renderParams(list: Node | null): string {
  const out: string[] = [];
  for (const p of kids(list)) {
    if (p.type === 'parameter_declaration') {
      const type = renderGoType(p.childForFieldName('type'));
      const names = p.childrenForFieldName('name').filter((c): c is Node => c != null).length;
      for (let i = 0; i < Math.max(1, names); i++) out.push(type);
    } else if (p.type === 'variadic_parameter_declaration') {
      out.push(`...${renderGoType(p.childForFieldName('type'))}`);
    }
  }
  return out.join(',');
}

function receiverBase(recv: Node | null): string {
  const decl = kids(recv).find((c) => c.type === 'parameter_declaration');
  let t: Node | null = decl?.childForFieldName('type') ?? null;
  while (t) {
    if (t.type === 'pointer_type' || t.type === 'parenthesized_type') t = kids(t)[0] ?? null;
    else if (t.type === 'generic_type') t = t.childForFieldName('type');
    else break;
  }
  return t ? t.text : '<receiver>';
}

/** `var X = func(...) {...}` -> unit X. Specs with other initializers are module code. */
function varSpec(node: Node): Classification {
  const names = node.childrenForFieldName('name').filter((c): c is Node => c != null);
  const values = kids(node.childForFieldName('value'));
  const units: UnitSpec[] = [];
  names.forEach((nameNode, i) => {
    const v = values[i];
    if (v?.type !== 'func_literal') return;
    units.push({
      name: nameNode.text,
      params: renderParams(v.childForFieldName('parameters')),
      kind: 'function',
      // A single `X = func...` spec hashes the whole spec; in `A, B = func..., f()` only the literal.
      hashNodes: names.length === 1 ? [node] : [v],
    });
  });
  return units.length ? { t: 'units', units } : { t: 'skip' };
}

function classify(node: Node, _ctx: Ctx): Classification | null {
  switch (node.type) {
    case 'package_clause':
    case 'import_declaration':
    case 'const_declaration':
    case 'type_declaration':
      return { t: 'exclude' };
    case 'function_declaration': {
      // A declaration without a body is implemented in assembly: nothing to cover.
      if (!node.childForFieldName('body')) return { t: 'exclude' };
      const name = node.childForFieldName('name')?.text ?? '<func>';
      const params = renderParams(node.childForFieldName('parameters'));
      return { t: 'units', units: [{ name, params, kind: 'function', hashNodes: [node] }] };
    }
    case 'method_declaration': {
      if (!node.childForFieldName('body')) return { t: 'exclude' };
      const name = `${receiverBase(node.childForFieldName('receiver'))}.${node.childForFieldName('name')?.text ?? '<method>'}`;
      const params = renderParams(node.childForFieldName('parameters'));
      return { t: 'units', units: [{ name, params, kind: 'method', hashNodes: [node] }] };
    }
    case 'var_declaration':
    case 'var_spec_list':
      return { t: 'descend' };
    case 'var_spec':
      return varSpec(node);
    default:
      return null;
  }
}

/** `var ( a = 1; X = func(){} )` is judged per spec for `<module>`. */
function moduleStatements(node: Node): Node[] {
  if (node.type !== 'var_declaration') return [node];
  const out: Node[] = [];
  for (const c of kids(node)) {
    if (c.type === 'var_spec') out.push(c);
    else if (c.type === 'var_spec_list') out.push(...kids(c).filter((s) => s.type === 'var_spec'));
  }
  return out;
}

export const goSpec: LangSpec = {
  commentTypes: new Set(['comment']),
  functionLike: new Set(['func_literal']),
  stringTypes: new Set(['interpreted_string_literal', 'raw_string_literal', 'rune_literal']),
  classify,
  normalizeLeaf(n) {
    // Statement terminators: a newline and `;` are the same to Go (gofmt reflows them), except
    // inside a `for` clause header.
    if (n.text.trim() === '') return null;
    if (n.type === ';' && n.parent?.type !== 'for_clause') return null;
    return undefined;
  },
  isTrivialStatement: (n) => n.type === 'var_spec' && !n.childForFieldName('value'),
  moduleStatements,
};

/**
 * Go import path of the package holding `path` (repo-relative POSIX): the module path of the
 * `go.mod` whose directory is the longest prefix of the file's directory, plus the file's directory
 * relative to it. Null when no `go.mod` is at or above the file.
 */
export function goPackageFor(path: string, goMods: GoModule[]): string | null {
  const d = posix.dirname(path);
  const dir = d === '.' ? '' : d;
  let best: GoModule | null = null;
  for (const m of goMods) {
    const under = m.dir === '' || dir === m.dir || dir.startsWith(`${m.dir}/`);
    if (under && (!best || m.dir.length > best.dir.length)) best = m;
  }
  if (!best) return null;
  const rel = best.dir === '' ? dir : dir.slice(best.dir.length + 1);
  return rel ? `${best.module}/${rel}` : best.module;
}
