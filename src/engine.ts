import type { Node } from 'web-tree-sitter';
import { hashTokens } from './hash.js';
import type { RawUnit, UnitKind } from './types.js';

/**
 * Generic unit-selection engine (see plans/code-coverage.md §3.1 in AwareRepo).
 *
 * Walk the tree. A function-like node becomes a unit only when no enclosing function-like node
 * exists; anything nested inside a unit rolls into it (we never descend into units). Containers
 * (classes, const-bound objects, namespaces) contribute to qualified names. Classes get a
 * synthetic `<class-init>` unit when they own executable code outside their units, and the file
 * gets a synthetic `<module>` unit when it has executable top-level code.
 */

/** Row where the first function-like descendant's `body` field starts (shallow BFS), or null. */
function findBodyRow(nodes: Node[]): number | null {
  let level: Node[] = nodes;
  for (let depth = 0; depth < 5 && level.length; depth++) {
    const next: Node[] = [];
    for (const n of level) {
      const body = n.childForFieldName('body');
      if (body) return body.startPosition.row;
      for (let i = 0; i < n.namedChildCount; i++) {
        const c = n.namedChild(i);
        if (c) next.push(c);
      }
    }
    level = next;
  }
  return null;
}

export type Mode = 'module' | 'class' | 'object';

export interface Ctx {
  chain: string[];
  mode: Mode;
  /** Namespace or package (C#), carried into units' packageName. */
  ns: string | null;
  cls?: { nodes: Node[] };
  /** The container node for class mode (e.g. Java record, for compact constructors). */
  container?: Node;
}

export interface UnitSpec {
  name: string;
  /** Rendered parameter list without parentheses; null for units that have none (accessors, synthetic). */
  params: string | null;
  kind: UnitKind;
  /** Nodes whose tokens form the unit (e.g. decorators + method). Range spans all of them. */
  hashNodes: Node[];
  /**
   * Row where the body begins, for grammars without a `body` field. `null` means the unit has no
   * separate body (bodyStartRel 0); left undefined, the engine looks for a `body` field.
   */
  bodyRow?: number | null;
  /**
   * Order-independent text that tells apart units whose signatures collide (the erased-away part of
   * the identity: nullability, generic arguments, receiver, `@JvmName`). Used only for a colliding
   * signature, as `signature@discriminator`; the `#2` ordinal then applies only to units that are
   * still identical. Never changes a non-colliding signature.
   */
  discriminator?: string;
}

export type Classification =
  | { t: 'units'; units: UnitSpec[]; classInit?: boolean }
  | {
      t: 'container';
      ckind: 'class' | 'object' | 'namespace';
      name: string;
      outerNode: Node;
      bodyNode: Node | null;
      /** Push name onto the qualified-name chain (default true). C# namespaces set this false. */
      pushChain?: boolean;
      ns?: string | null;
      /** Class-level executable code outside members (e.g. decorators): feeds <class-init>. */
      triggerNodes?: Node[];
      extraUnits?: UnitSpec[];
      /**
       * Range of the synthetic `<class-init>`: the union of its own code nodes instead of the whole
       * class (Kotlin: init blocks, property initializers and primary-constructor parameters).
       */
      initSpansNodes?: boolean;
    }
  | { t: 'opaque' }
  | { t: 'classInit' }
  | { t: 'exclude' }
  | { t: 'skip' }
  | { t: 'setNamespace'; ns: string }
  | { t: 'descend' };

export interface LangSpec {
  commentTypes: Set<string>;
  functionLike: Set<string>;
  /** Node types normalized as a single string token. */
  stringTypes: Set<string>;
  classify(node: Node, ctx: Ctx): Classification | null;
  normalizeString?(node: Node): string;
  /** Return null to drop the leaf, a string to replace it, undefined for default. */
  normalizeLeaf?(node: Node): string | null | undefined;
  /** Tokens to wrap around a child (e.g. parenthesize a bare arrow parameter). */
  wrapChild?(parent: Node, child: Node): [string, string] | null;
  /** Top-level statements that never make a `<module>` unit by themselves (directives, docstrings, re-exports). */
  isTrivialStatement?(node: Node): boolean;
  /**
   * Split a top-level statement into the parts judged separately for `<module>` (Go: a grouped
   * `var ( ... )` is one statement, but its func-valued specs are units and the rest is module
   * code). Default: the statement itself.
   */
  moduleStatements?(node: Node): Node[];
  /** File-level package (Java). */
  packageOf?(root: Node): string | null;
}

export function kids(n: Node | null | undefined): Node[] {
  if (!n) return [];
  return (n.namedChildren as (Node | null)[]).filter((c): c is Node => c != null);
}

export function allKids(n: Node): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < n.childCount; i++) {
    const c = n.child(i);
    if (c) out.push(c);
  }
  return out;
}

export function collapse(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

const CLOSERS = new Set([')', ']', '}', '>']);

export function runEngine(root: Node, spec: LangSpec): RawUnit[] {
  const placeholders = new Map<number, string>();
  const excluded = new Set<number>();
  const statements: Node[] = [];
  const units: RawUnit[] = [];
  const discriminators = new Map<RawUnit, string>();
  const filePackage = spec.packageOf?.(root) ?? null;

  function isTrailingComma(n: Node): boolean {
    let next = n.nextSibling;
    while (next && spec.commentTypes.has(next.type)) next = next.nextSibling;
    if (next && !CLOSERS.has(next.type)) return false;
    const parent = n.parent;
    if (!parent) return false;
    // Python: `(a,)` is a one-element tuple, so its comma is meaningful. Everywhere else a comma
    // directly before a closer is cosmetic.
    if (parent.type === 'tuple') {
      let commas = 0;
      for (const c of allKids(parent)) if (c.type === ',') commas++;
      return commas >= 2;
    }
    return true;
  }

  function emit(nodes: Node[]): { tokens: string[]; rows: Set<number> } {
    const tokens: string[] = [];
    const rows = new Set<number>();
    const rootIds = new Set(nodes.map((n) => n.id));
    const addRows = (n: Node) => {
      for (let r = n.startPosition.row; r <= n.endPosition.row; r++) rows.add(r);
    };
    const visit = (n: Node) => {
      // Units and nested classes inside a container are not part of the container's code:
      // adding, removing or editing a method must not change <module> or <class-init>.
      if (!rootIds.has(n.id) && (placeholders.has(n.id) || excluded.has(n.id))) return;
      if (spec.commentTypes.has(n.type)) return;
      if (spec.stringTypes.has(n.type)) {
        tokens.push(spec.normalizeString ? spec.normalizeString(n) : n.text);
        addRows(n);
        return;
      }
      if (n.childCount === 0) {
        const custom = spec.normalizeLeaf?.(n);
        if (custom === null) return;
        if (n.type === ',' && isTrailingComma(n)) return;
        const tok = custom ?? n.text;
        if (tok === '') return;
        tokens.push(tok);
        addRows(n);
        return;
      }
      for (const c of allKids(n)) {
        const wrap = spec.wrapChild?.(n, c);
        if (wrap) tokens.push(wrap[0]);
        visit(c);
        if (wrap) tokens.push(wrap[1]);
      }
    };
    for (const n of nodes) visit(n);
    return { tokens, rows };
  }

  function pushUnit(
    signature: string,
    name: string,
    kind: UnitKind,
    nodes: Node[],
    ns: string | null,
    rangeNodes: Node[] = nodes,
    bodyRowOverride?: number | null,
  ) {
    const { tokens, rows } = emit(nodes);
    let start = Infinity;
    let end = -Infinity;
    for (const n of rangeNodes) {
      start = Math.min(start, n.startPosition.row);
      let e = n.endPosition.row;
      if (n.endPosition.column === 0 && e > n.startPosition.row) e -= 1;
      end = Math.max(end, e);
    }
    const bodyRow =
      kind === 'module' || kind === 'class-init' || kind === 'template'
        ? null
        : bodyRowOverride !== undefined
          ? bodyRowOverride
          : findBodyRow(rangeNodes);
    const bodyStartRel = bodyRow === null ? 0 : Math.max(0, Math.min(bodyRow, end) - start);
    const codeRelLines = [...rows].filter((r) => r >= start && r <= end).map((r) => r - start).sort((a, b) => a - b);
    const unit: RawUnit = {
      signature,
      name,
      kind,
      startLine: start + 1,
      endLine: end + 1,
      codeRelLines,
      bodyStartRel,
      bodyHash: hashTokens(tokens),
      packageName: ns ?? filePackage,
    };
    units.push(unit);
    return unit;
  }

  function addUnit(u: UnitSpec, ctx: Ctx) {
    const qual = [...ctx.chain, u.name].join('.');
    const signature = u.params === null ? qual : `${qual}(${u.params})`;
    const unit = pushUnit(signature, qual, u.kind, u.hashNodes, ctx.ns, u.hashNodes, u.bodyRow);
    if (u.discriminator) discriminators.set(unit, u.discriminator);
    for (const n of u.hashNodes) placeholders.set(n.id, signature);
  }

  function visitChildren(node: Node, ctx: Ctx, statementLevel: boolean) {
    // setNamespace mutates `local`, so it applies to following siblings only.
    const local: Ctx = { ...ctx };
    for (const child of kids(node)) {
      if (spec.commentTypes.has(child.type)) continue;
      if (statementLevel && local.mode === 'module') statements.push(child);
      visit(child, local);
    }
  }

  function visit(node: Node, ctx: Ctx) {
    let c = spec.classify(node, ctx);
    if (!c) {
      if (ctx.mode === 'class') c = { t: 'skip' };
      else if (spec.functionLike.has(node.type)) c = { t: 'opaque' };
      else c = { t: 'descend' };
    }
    switch (c.t) {
      case 'descend':
        visitChildren(node, ctx, false);
        return;
      case 'units':
        for (const u of c.units) addUnit(u, ctx);
        if (c.classInit && ctx.cls) ctx.cls.nodes.push(node);
        return;
      case 'classInit':
        if (ctx.cls) ctx.cls.nodes.push(node);
        return;
      case 'exclude':
        excluded.add(node.id);
        return;
      case 'setNamespace':
        ctx.ns = c.ns;
        excluded.add(node.id);
        return;
      case 'container': {
        const isClass = c.ckind === 'class';
        const chain = c.pushChain === false ? ctx.chain : [...ctx.chain, c.name];
        const inner: Ctx = {
          chain,
          mode: isClass ? 'class' : c.ckind === 'object' ? 'object' : 'module',
          ns: c.ns !== undefined ? c.ns : ctx.ns,
          cls: isClass ? { nodes: [...(c.triggerNodes ?? [])] } : undefined,
          container: isClass ? node : undefined,
        };
        if (isClass) placeholders.set(c.outerNode.id, `class:${chain.join('.')}`);
        for (const u of c.extraUnits ?? []) addUnit(u, inner);
        if (c.bodyNode) visitChildren(c.bodyNode, inner, c.ckind === 'namespace');
        if (isClass && inner.cls!.nodes.length) {
          // <class-init> hashes only the class's own executable code (field initializers, static
          // blocks, class decorators), and spans the whole class for line attribution.
          const qual = `${chain.join('.')}.<class-init>`;
          pushUnit(qual, qual, 'class-init', inner.cls!.nodes, inner.ns, c.initSpansNodes ? inner.cls!.nodes : [c.outerNode]);
        }
        return;
      }
      default:
        return; // opaque, skip
    }
  }

  visitChildren(root, { chain: [], mode: 'module', ns: null }, true);

  // <module>: the top-level statements that hold executable code outside every unit. Statements
  // that wrap units (`export const A = () => …`) are not module code.
  const hasMarked = (n: Node): boolean => {
    if (placeholders.has(n.id)) return true;
    for (const c of kids(n)) if (hasMarked(c)) return true;
    return false;
  };
  const moduleStatements = spec.moduleStatements ? statements.flatMap((s) => spec.moduleStatements!(s)) : statements;
  const pureStatements = moduleStatements.filter(
    (s) => !excluded.has(s.id) && !(spec.isTrivialStatement?.(s) ?? false) && !hasMarked(s),
  );
  if (pureStatements.length) pushUnit('<module>', '<module>', 'module', pureStatements, null, [root]);

  // Collisions: units with an order-independent discriminator take it first, so reordering
  // declarations never swaps ids. Whatever still collides gets #2, #3 by source order.
  const bySig = new Map<string, RawUnit[]>();
  for (const u of units) bySig.set(u.signature, [...(bySig.get(u.signature) ?? []), u]);
  for (const group of bySig.values()) {
    if (group.length < 2) continue;
    for (const u of group) {
      const d = discriminators.get(u);
      if (d) u.signature = `${u.signature}@${d}`;
    }
  }
  const seen = new Map<string, number>();
  for (const u of units.sort((a, b) => a.startLine - b.startLine || a.signature.localeCompare(b.signature))) {
    const n = (seen.get(u.signature) ?? 0) + 1;
    seen.set(u.signature, n);
    if (n > 1) u.signature = `${u.signature}#${n}`;
  }
  return units;
}
