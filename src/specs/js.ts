import type { Node } from 'web-tree-sitter';
import { allKids, collapse, kids, type Classification, type Ctx, type LangSpec, type UnitSpec } from '../engine.js';

/** JavaScript / TypeScript / TSX: React, Next.js, Angular, Node (Express, Nest). See §3.2. */

const FN = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
const UNWRAP = new Set([
  'parenthesized_expression',
  'as_expression',
  'satisfies_expression',
  'non_null_expression',
  'await_expression',
]);
const EXCLUDE = new Set([
  'import_statement',
  'interface_declaration',
  'type_alias_declaration',
  'ambient_declaration',
  'function_signature',
]);

/** The function a declaration ultimately wraps: `() => …`, `memo(() => …)`, `forwardRef(memo(function () {}))`. */
export function unwrapFn(v: Node | null | undefined, depth = 0): Node | null {
  if (!v || depth > 4) return null;
  if (FN.has(v.type)) return v;
  if (UNWRAP.has(v.type)) return unwrapFn(kids(v)[0], depth + 1);
  if (v.type === 'call_expression') {
    const args = v.childForFieldName('arguments');
    for (const a of kids(args)) {
      if (FN.has(a.type) || a.type === 'call_expression' || UNWRAP.has(a.type)) {
        const f = unwrapFn(a, depth + 1);
        if (f) return f;
      }
    }
  }
  return null;
}

function objectHasFns(obj: Node): boolean {
  for (const m of kids(obj)) {
    if (m.type === 'method_definition') return true;
    if (m.type === 'pair') {
      const v = m.childForFieldName('value');
      if (unwrapFn(v)) return true;
      if (v?.type === 'object' && objectHasFns(v)) return true;
    }
  }
  return false;
}

function keyName(n: Node | null): string {
  if (!n) return '<anonymous>';
  if (n.type === 'string') return `'${n.text.slice(1, -1)}'`;
  return collapse(n.text);
}

function renderPattern(n: Node | null): string {
  if (!n) return '';
  if (n.type === 'assignment_pattern' || n.type === 'object_assignment_pattern') {
    return renderPattern(n.childForFieldName('left') ?? kids(n)[0]);
  }
  if (n.type === 'rest_pattern') return `...${renderPattern(kids(n)[0])}`;
  if (n.childCount === 0) return n.text;
  let out = '';
  for (const c of allKids(n)) {
    if (c.type === 'comment') continue;
    const s = renderPattern(c);
    out += s === ',' ? ', ' : s;
  }
  return out;
}

function typeText(n: Node | null): string {
  if (!n) return '';
  return collapse(n.text.replace(/^\s*:/, ''));
}

function renderParam(p: Node): string | null {
  switch (p.type) {
    case 'required_parameter':
    case 'optional_parameter': {
      const pattern = p.childForFieldName('pattern');
      if (!pattern || pattern.type === 'this') return null;
      let s = renderPattern(pattern);
      if (p.type === 'optional_parameter') s += '?';
      const t = p.childForFieldName('type');
      if (t) s += `: ${typeText(t)}`;
      return s;
    }
    case 'comment':
    case 'decorator':
      return null;
    default:
      return renderPattern(p);
  }
}

export function jsParams(fn: Node): string {
  const single = fn.childForFieldName('parameter');
  if (single) return single.text;
  const params = fn.childForFieldName('parameters');
  return kids(params)
    .map(renderParam)
    .filter((s): s is string => s !== null && s !== '')
    .join(', ');
}

function precedingDecorators(node: Node): Node[] {
  const out: Node[] = [];
  let prev = node.previousNamedSibling;
  while (prev && (prev.type === 'decorator' || prev.type === 'comment')) {
    if (prev.type === 'decorator') out.unshift(prev);
    prev = prev.previousNamedSibling;
  }
  return out;
}

function methodUnit(node: Node, inClass: boolean): UnitSpec | null {
  if (!node.childForFieldName('body')) return null;
  const nameNode = node.childForFieldName('name');
  let name = keyName(nameNode);
  let kind: UnitSpec['kind'] = 'method';
  for (const c of allKids(node)) {
    if (nameNode && c.id === nameNode.id) break;
    if (c.type === 'get' || c.type === 'set') {
      name = `${c.type} ${name}`;
      kind = 'accessor';
    }
  }
  if (name === 'constructor') kind = 'constructor';
  return {
    name,
    params: jsParams(node),
    kind,
    hashNodes: inClass ? [...precedingDecorators(node), node] : [node],
  };
}

function calleeName(call: Node): string {
  const fn = call.childForFieldName('function');
  let callee = collapse(fn?.text ?? '<call>').replace(/\s*\.\s*/g, '.');
  if (callee.length > 80) callee = `${callee.slice(0, 77)}...`;
  const first = kids(call.childForFieldName('arguments'))[0];
  let lit = '';
  if (first && (first.type === 'string' || first.type === 'number')) {
    lit = first.type === 'string' ? `'${first.text.slice(1, -1)}'` : first.text;
  } else if (first && first.type === 'template_string' && !kids(first).some((k) => k.type === 'template_substitution')) {
    lit = first.text;
  }
  return `${callee}(${lit})`;
}

function decoratorName(dec: Node): string | null {
  const expr = kids(dec)[0];
  if (!expr) return null;
  if (expr.type === 'call_expression') return expr.childForFieldName('function')?.text ?? null;
  return expr.text;
}

function classContainer(node: Node): Classification {
  const name = node.childForFieldName('name')?.text ?? 'default';
  let outer = node;
  let decorators = kids(node).filter((c) => c.type === 'decorator');
  const parent = node.parent;
  if (parent?.type === 'export_statement') {
    const pd = kids(parent).filter((c) => c.type === 'decorator');
    if (pd.length) {
      outer = parent;
      decorators = pd;
    }
  }
  const extraUnits: UnitSpec[] = [];
  for (const dec of decorators) {
    if (decoratorName(dec) !== 'Component') continue;
    const call = kids(dec)[0];
    const obj = kids(call?.childForFieldName('arguments'))[0];
    if (obj?.type !== 'object') continue;
    for (const pair of kids(obj)) {
      if (pair.type === 'pair' && keyName(pair.childForFieldName('key')) === 'template') {
        extraUnits.push({ name: '<template>', params: null, kind: 'template', hashNodes: [pair] });
      }
    }
  }
  return {
    t: 'container',
    ckind: 'class',
    name,
    outerNode: outer,
    bodyNode: node.childForFieldName('body'),
    triggerNodes: decorators,
    extraUnits,
  };
}

function classify(node: Node, ctx: Ctx): Classification | null {
  const t = node.type;

  if (ctx.mode === 'class') {
    if (t === 'method_definition') {
      const u = methodUnit(node, true);
      return u ? { t: 'units', units: [u] } : { t: 'skip' };
    }
    if (t === 'public_field_definition' || t === 'field_definition') {
      const v = node.childForFieldName('value');
      const nameN = node.childForFieldName('name') ?? node.childForFieldName('property');
      const fn = unwrapFn(v);
      if (fn && nameN) {
        return { t: 'units', units: [{ name: keyName(nameN), params: jsParams(fn), kind: 'method', hashNodes: [node] }] };
      }
      return v ? { t: 'classInit' } : { t: 'skip' };
    }
    if (t === 'class_static_block') return { t: 'classInit' };
    return { t: 'skip' };
  }

  if (ctx.mode === 'object') {
    if (t === 'method_definition') {
      const u = methodUnit(node, false);
      return u ? { t: 'units', units: [u] } : { t: 'opaque' };
    }
    if (t === 'pair') {
      const key = keyName(node.childForFieldName('key'));
      const v = node.childForFieldName('value');
      const fn = unwrapFn(v);
      if (fn) return { t: 'units', units: [{ name: key, params: jsParams(fn), kind: 'method', hashNodes: [node] }] };
      if (v?.type === 'object' && objectHasFns(v)) {
        return { t: 'container', ckind: 'object', name: key, outerNode: node, bodyNode: v };
      }
    }
    return { t: 'opaque' };
  }

  // module mode
  if (EXCLUDE.has(t)) return { t: 'exclude' };
  if (t === 'function_declaration' || t === 'generator_function_declaration') {
    if (!node.childForFieldName('body')) return { t: 'exclude' };
    const name = node.childForFieldName('name')?.text ?? 'default';
    return { t: 'units', units: [{ name, params: jsParams(node), kind: 'function', hashNodes: [node] }] };
  }
  if (t === 'class_declaration' || t === 'abstract_class_declaration' || t === 'class') return classContainer(node);
  if (t === 'internal_module') {
    const name = node.childForFieldName('name')?.text ?? '<namespace>';
    return { t: 'container', ckind: 'namespace', name, outerNode: node, bodyNode: node.childForFieldName('body') };
  }
  if (t === 'variable_declarator') {
    const nameN = node.childForFieldName('name');
    const v = node.childForFieldName('value');
    if (!nameN || nameN.type !== 'identifier' || !v) return { t: 'descend' };
    const fn = unwrapFn(v);
    if (fn) return { t: 'units', units: [{ name: nameN.text, params: jsParams(fn), kind: 'function', hashNodes: [node] }] };
    if (v.type === 'object' && objectHasFns(v)) {
      return { t: 'container', ckind: 'object', name: nameN.text, outerNode: node, bodyNode: v };
    }
    if (v.type === 'class') return { ...(classContainer(v) as Extract<Classification, { t: 'container' }>), name: nameN.text };
    return { t: 'descend' };
  }
  if (t === 'export_statement') {
    const v = node.childForFieldName('value');
    if (v && v.type !== 'class') {
      const fn = unwrapFn(v);
      if (fn) {
        const name = fn.childForFieldName('name')?.text ?? 'default';
        return { t: 'units', units: [{ name, params: jsParams(fn), kind: 'function', hashNodes: [node] }] };
      }
    }
    return { t: 'descend' };
  }
  if (t === 'expression_statement') {
    let e = kids(node)[0];
    while (e && e.type === 'await_expression') e = kids(e)[0];
    if (e?.type === 'call_expression') {
      const fns = kids(e.childForFieldName('arguments')).filter((a) => FN.has(a.type));
      if (fns.length) {
        const name = calleeName(e);
        return {
          t: 'units',
          units: fns.map((fn) => ({ name, params: jsParams(fn), kind: 'callback' as const, hashNodes: [fn] })),
        };
      }
    }
    if (e?.type === 'assignment_expression') {
      const left = e.childForFieldName('left');
      const right = e.childForFieldName('right');
      const name = collapse(left?.text ?? '').replace(/\s*\.\s*/g, '.');
      const fn = unwrapFn(right);
      if (fn && name) return { t: 'units', units: [{ name, params: jsParams(fn), kind: 'function', hashNodes: [node] }] };
      if (right?.type === 'object' && name && objectHasFns(right)) {
        return { t: 'container', ckind: 'object', name, outerNode: node, bodyNode: right };
      }
    }
    return { t: 'descend' };
  }
  return null;
}

function isTrivialStatement(n: Node): boolean {
  if (n.type === 'empty_statement') return true;
  if (n.type === 'expression_statement') {
    const e = kids(n)[0];
    return e?.type === 'string'; // directive prologue: 'use client', 'use strict'
  }
  if (n.type === 'export_statement') {
    // re-exports: export { a } from './a'; export * from './b'
    return !n.childForFieldName('declaration') && !n.childForFieldName('value');
  }
  return false;
}

export const jsSpec: LangSpec = {
  commentTypes: new Set(['comment', 'html_comment']),
  functionLike: FN,
  stringTypes: new Set(['string']),
  classify,
  normalizeString: (n) => `"${n.text.slice(1, -1)}"`,
  normalizeLeaf(n) {
    if (n.type === ';') return n.parent?.type === 'for_statement' ? undefined : null;
    if (n.type === 'jsx_text') {
      const s = collapse(n.text);
      return s === '' ? null : s;
    }
    return undefined;
  },
  wrapChild(parent, child) {
    if (parent.type === 'arrow_function' && child.type === 'identifier') {
      const p = parent.childForFieldName('parameter');
      if (p && p.id === child.id) return ['(', ')'];
    }
    return null;
  },
  isTrivialStatement,
};

/** Next.js file attributes. */
export function jsFileInfo(root: Node): { directive: string | null; edgeRuntime: boolean } {
  let directive: string | null = null;
  for (const s of kids(root)) {
    if (s.type === 'comment') continue;
    const e = s.type === 'expression_statement' ? kids(s)[0] : null;
    if (e?.type === 'string') {
      const v = e.text.slice(1, -1);
      if (v === 'use client' || v === 'use server') directive = v;
      continue;
    }
    break;
  }
  let edgeRuntime = false;
  for (const s of kids(root)) {
    if (s.type !== 'export_statement') continue;
    const decl = s.childForFieldName('declaration');
    if (decl?.type !== 'lexical_declaration') continue;
    for (const d of kids(decl)) {
      if (d.type !== 'variable_declarator') continue;
      if (d.childForFieldName('name')?.text !== 'runtime') continue;
      const v = d.childForFieldName('value');
      if (v?.type === 'string' && /^(experimental-)?edge$/.test(v.text.slice(1, -1))) edgeRuntime = true;
    }
  }
  return { directive, edgeRuntime };
}
