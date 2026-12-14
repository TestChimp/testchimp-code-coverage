import type { Node } from 'web-tree-sitter';
import { allKids, kids, type Classification, type Ctx, type LangSpec, type UnitSpec } from '../engine.js';

/**
 * Kotlin (JVM). Extends plans/code-coverage.md §3 (AwareRepo). The qualified container is like
 * Java's, and `packageName` comes from the `package` header (null without one, like Java).
 *
 * | Construct                                                              | Signature                      |
 * |------------------------------------------------------------------------|--------------------------------|
 * | `fun total(items: List<Item>, vararg tags: String)`                    | `total(List,String[])`         |
 * | extension `fun String?.slugify(max: Int = 40)`                         | `String.slugify(Int)`          |
 * | class or interface member with a body                                  | `OrderService.refund(String,Long)` |
 * | `companion object { fun of(x: Int) }` (a named companion: its name)   | `Order.Companion.of(Int)`      |
 * | `object Registry { fun get() }`, nested `object`                       | `Registry.get()`, `Outer.Inner.get()` |
 * | secondary `constructor(id: String)`                                    | `Order.<init>(String)`         |
 * | `init {}`, property initializers and delegates, primary-constructor default values, enum entries | `Order.<class-init>` |
 * | property accessors with a body                                         | `Order.total.get`, `Order.total.set`, top-level `total.get` |
 * | top-level property initializers                                        | `<module>`                     |
 * | `fun` without a body (abstract, interface), `expect` declarations      | not units                      |
 * | lambdas, anonymous functions, `object :` expressions, local functions  | roll into the enclosing unit   |
 * | `inline fun`, `suspend fun`, `operator fun`, `infix fun`               | ordinary units                 |
 *
 * - Params: types only. Annotations removed, generics erased, nullable `?` stripped (JVM overloads
 *   cannot differ by nullability), `vararg x: T` is `T[]`, function types have no whitespace
 *   (`(Int)->Unit`, `String.(Int)->Unit`). Default values are siblings of `parameter` in this
 *   grammar and never reach the signature. An extension receiver is rendered the same way and
 *   prefixes the name (`String.slugify`), also for extension properties (`Order.label.get`).
 * - The grammar has no `body` or `parameters` fields (8 fields in total), so children are walked
 *   by type and position. `bodyStartRel` is the row of the `{` of a block body, 0 for an
 *   expression body.
 * - `<class-init>` is one JaCoCo method with the constructors, so it is matched by line range
 *   only: its range is the union of the `init` blocks, property initializers, enum entries and,
 *   when a parameter has a default value, the primary constructor (default values land on the
 *   class header line). The annotation line above `class` is owned by no unit. A class with only
 *   a plain primary constructor has no unit.
 * - `const val` emits no code, so it never makes `<class-init>` or `<module>`. A top-level
 *   property with both an initializer and an accessor is a unit for the accessor only (its
 *   initializer is not `<module>` code).
 * - `ERROR` nodes (syntax the grammar does not know: `when` guards, context parameters, `$$`
 *   strings) are skipped; the scanner warns, see `scanRaw`.
 * - `.kts` scripts are never scanned (`detectLanguage`).
 */

const TYPE_NODES = new Set(['user_type', 'nullable_type', 'function_type', 'parenthesized_type']);
const NOT_A_RECEIVER = new Set(['modifiers', 'type_parameters', 'line_comment', 'block_comment']);

const unquote = (s: string) => s.replace(/`/g, '');

function isComment(n: Node): boolean {
  return n.type === 'line_comment' || n.type === 'block_comment';
}

/** Type text: `?`, generic arguments, annotations and whitespace removed. */
export function renderKotlinType(n: Node | null, raw = false): string {
  if (!n) return '?';
  switch (n.type) {
    case 'nullable_type':
    case 'parenthesized_type': {
      const inner = kids(n).filter((c) => !isComment(c) && c.type !== 'type_modifiers');
      const t = renderKotlinType(inner[inner.length - 1] ?? null, raw);
      if (!raw) return t;
      return n.type === 'nullable_type' ? `${t}?` : `(${t})`;
    }
    case 'user_type': {
      const base = kids(n)
        .filter((c) => c.type === 'identifier')
        .map((c) => unquote(c.text))
        .join('.');
      const args = kids(n).find((c) => c.type === 'type_arguments');
      if (!raw || !args) return base;
      const rendered = kids(args)
        .filter((c) => !isComment(c))
        .map((p) => {
          if (p.type !== 'type_projection') return renderKotlinType(p, true);
          const parts = kids(p).filter((c) => !isComment(c));
          const t = parts.find((c) => c.type !== 'variance_modifier');
          const v = parts.find((c) => c.type === 'variance_modifier');
          return t ? `${v ? `${v.text} ` : ''}${renderKotlinType(t, true)}` : '*';
        });
      return `${base}<${rendered.join(',')}>`;
    }
    case 'function_type': {
      const parts = kids(n).filter((c) => !isComment(c) && c.type !== 'type_modifiers');
      const pi = parts.findIndex((c) => c.type === 'function_type_parameters');
      if (pi < 0) break;
      const receiver = pi > 0 ? renderKotlinType(parts[pi - 1], raw) : '';
      const params = kids(parts[pi])
        .filter((c) => !isComment(c))
        .map((p) => (p.type === 'parameter' ? renderKotlinType(lastType(p), raw) : renderKotlinType(p, raw)));
      const ret = renderKotlinType(parts[pi + 1] ?? null, raw);
      return `${receiver ? `${receiver}.` : ''}(${params.join(',')})->${ret}`;
    }
  }
  return n.text.replace(/\s+/g, '').replace(/\?/g, '');
}

function lastType(p: Node): Node | null {
  const ts = kids(p).filter((c) => !isComment(c) && c.type !== 'identifier' && c.type !== 'parameter_modifiers');
  return ts[ts.length - 1] ?? null;
}

function renderParams(list: Node | null, raw = false): string {
  const out: string[] = [];
  let vararg = false;
  for (const c of kids(list)) {
    if (c.type === 'parameter_modifiers') {
      if (kids(c).some((m) => m.type === 'parameter_modifier' && m.text === 'vararg')) vararg = true;
    } else if (c.type === 'parameter') {
      out.push(renderKotlinType(lastType(c), raw) + (vararg ? '[]' : ''));
      vararg = false;
    }
    // anything else is a default value expression (a sibling of its parameter) or a comment
  }
  return out.join(',');
}

function nameOf(node: Node): string {
  return unquote(node.childForFieldName('name')?.text ?? '<anonymous>');
}

function hasModifier(node: Node, kind: string, text: string): boolean {
  const mods = kids(node).find((c) => c.type === 'modifiers');
  return kids(mods).some((m) => m.type === kind && m.text === text);
}

/** Row of the `{` of a block body; null for an expression body. */
function bodyRowOf(body: Node | undefined): number | null {
  const first = kids(body).find((c) => !isComment(c));
  return first?.type === 'block' ? first.startPosition.row : null;
}

/**
 * Grammar quirk: an annotation with arguments before some top-level declarations parses as a
 * separate `annotated_expression` statement just before the (then unannotated) declaration.
 */
function detachedAnnotation(node: Node): Node | null {
  let prev = node.previousSibling;
  while (prev && isComment(prev)) prev = prev.previousSibling;
  return prev?.type === 'annotated_expression' ? prev : null;
}

/** The `@JvmName("x")` value on a declaration, or null. */
function jvmNameOf(node: Node): string | null {
  const mods = kids(node).find((c) => c.type === 'modifiers');
  const loose = detachedAnnotation(node)?.text ?? '';
  const m = /@(?:\w+:)?JvmName\(\s*(?:name\s*=\s*)?"([^"]*)"/.exec(`${mods?.text ?? ''} ${loose}`);
  return m ? m[1] : null;
}

function functionUnit(node: Node, ctx: Ctx): UnitSpec | null {
  const body = kids(node).find((c) => c.type === 'function_body');
  const nameNode = node.childForFieldName('name');
  if (!body || !nameNode || hasModifier(node, 'platform_modifier', 'expect')) return null;
  let receiver: Node | null = null;
  for (const c of kids(node)) {
    if (c.id === nameNode.id) break;
    if (!NOT_A_RECEIVER.has(c.type)) receiver = c;
  }
  const name = unquote(nameNode.text);
  const paramList = kids(node).find((c) => c.type === 'function_value_parameters') ?? null;
  const jvmName = jvmNameOf(node);
  const detached = detachedAnnotation(node);
  return {
    name: receiver ? `${renderKotlinType(receiver)}.${name}` : name,
    params: renderParams(paramList),
    kind: ctx.mode === 'class' ? 'method' : 'function',
    // a detached annotation belongs to the unit, so the hash does not depend on how it parsed
    hashNodes: detached ? [detached, node] : [node],
    bodyRow: bodyRowOf(body),
    // what the signature erased: receiver and parameter types with nullability and generic
    // arguments, plus the @JvmName value. Applied only when two signatures collide.
    discriminator: `${receiver ? `${renderKotlinType(receiver, true)}.` : ''}(${renderParams(paramList, true)})${jvmName ? `;${jvmName}` : ''}`,
  };
}

function propertyClassification(node: Node, ctx: Ctx): Classification {
  const parts = kids(node).filter((c) => !isComment(c));
  const decl = parts.find((c) => c.type === 'variable_declaration');
  const name = unquote(kids(decl).find((c) => c.type === 'identifier')?.text ?? '<property>');
  // an extension property has its receiver type before the declaration
  let receiver: Node | null = null;
  for (const c of parts) {
    if (c.id === decl?.id) break;
    if (TYPE_NODES.has(c.type)) receiver = c;
  }
  const prefix = `${receiver ? `${renderKotlinType(receiver)}.` : ''}${name}`;
  const units: UnitSpec[] = [];
  for (const acc of parts.filter((c) => c.type === 'getter' || c.type === 'setter')) {
    const body = kids(acc).find((c) => c.type === 'function_body');
    if (!body) continue; // `get`, `private set`
    units.push({
      name: `${prefix}.${acc.type === 'getter' ? 'get' : 'set'}`,
      params: null,
      kind: 'accessor',
      hashNodes: [acc],
      bodyRow: bodyRowOf(body),
    });
  }
  const afterDecl = decl ? parts.slice(parts.indexOf(decl) + 1) : [];
  const hasInit = afterDecl.some((c) => c.type !== 'getter' && c.type !== 'setter') && !hasModifier(node, 'property_modifier', 'const');
  const inClass = ctx.mode === 'class';
  if (units.length) return { t: 'units', units, classInit: hasInit && inClass };
  if (hasInit) return inClass ? { t: 'classInit' } : { t: 'opaque' };
  return inClass ? { t: 'skip' } : { t: 'exclude' };
}

function hasDefaultValue(primary: Node): boolean {
  return kids(primary).some((cp) => kids(cp).some((p) => p.type === 'class_parameter' && allKids(p).some((c) => c.type === '=')));
}

function typeContainer(node: Node, name: string): Classification {
  if (hasModifier(node, 'platform_modifier', 'expect')) return { t: 'exclude' };
  const primary = kids(node).find((c) => c.type === 'primary_constructor');
  return {
    t: 'container',
    ckind: 'class',
    name,
    outerNode: node,
    bodyNode: kids(node).find((c) => c.type === 'class_body' || c.type === 'enum_class_body') ?? null,
    triggerNodes: primary && hasDefaultValue(primary) ? [primary] : undefined,
    initSpansNodes: true,
  };
}

function classify(node: Node, ctx: Ctx): Classification | null {
  switch (node.type) {
    case 'ERROR':
      return { t: 'exclude' };
    case 'package_header':
    case 'import':
    case 'annotated_expression': // see jvmNameOf: a detached annotation, not module code
    case 'file_annotation':
    case 'type_alias':
      return { t: 'exclude' };
    case 'function_declaration': {
      const u = functionUnit(node, ctx);
      return u ? { t: 'units', units: [u] } : { t: 'exclude' };
    }
    case 'class_declaration':
    case 'object_declaration':
      return typeContainer(node, nameOf(node));
    case 'companion_object':
      return typeContainer(node, node.childForFieldName('name') ? nameOf(node) : 'Companion');
    case 'secondary_constructor': {
      const block = kids(node).find((c) => c.type === 'block');
      return {
        t: 'units',
        units: [
          {
            name: '<init>',
            params: renderParams(kids(node).find((c) => c.type === 'function_value_parameters') ?? null),
            discriminator: `(${renderParams(kids(node).find((c) => c.type === 'function_value_parameters') ?? null, true)})`,
            kind: 'constructor',
            hashNodes: [node],
            bodyRow: block ? block.startPosition.row : null,
          },
        ],
      };
    }
    case 'anonymous_initializer':
    case 'enum_entry':
      return ctx.mode === 'class' ? { t: 'classInit' } : { t: 'exclude' };
    case 'property_declaration':
      return propertyClassification(node, ctx);
    default:
      return null;
  }
}

export const kotlinSpec: LangSpec = {
  commentTypes: new Set(['line_comment', 'block_comment']),
  functionLike: new Set(['lambda_literal', 'anonymous_function']),
  stringTypes: new Set(),
  classify,
  // `;` is an optional statement separator
  normalizeLeaf: (n) => (n.type === ';' ? null : undefined),
  packageOf(root) {
    const header = kids(root).find((c) => c.type === 'package_header');
    const id = kids(header).find((c) => c.type === 'qualified_identifier' || c.type === 'identifier');
    return id ? unquote(id.text).replace(/\s+/g, '') : null;
  },
};
