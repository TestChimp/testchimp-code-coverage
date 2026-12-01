import type { Node } from 'web-tree-sitter';
import { kids, type Classification, type Ctx, type LangSpec } from '../engine.js';

/** Python. See §3.4. */

function paramName(p: Node): string | null {
  switch (p.type) {
    case 'identifier':
      return p.text;
    case 'typed_parameter': {
      const inner = kids(p).find((c) => c.type !== 'type');
      return inner ? paramName(inner) : null;
    }
    case 'default_parameter':
    case 'typed_default_parameter': {
      const n = p.childForFieldName('name');
      return n ? paramName(n) : null;
    }
    case 'list_splat_pattern':
      return `*${kids(p)[0]?.text ?? ''}`;
    case 'dictionary_splat_pattern':
      return `**${kids(p)[0]?.text ?? ''}`;
    case 'positional_separator':
      return '/';
    case 'keyword_separator':
      return '*';
    default:
      return null;
  }
}

function renderParams(fn: Node): string {
  return kids(fn.childForFieldName('parameters'))
    .map(paramName)
    .filter((s): s is string => !!s)
    .join(', ');
}

function decoratorExprs(decorated: Node): Node[] {
  return kids(decorated)
    .filter((c) => c.type === 'decorator')
    .map((d) => kids(d)[0])
    .filter((e): e is Node => !!e);
}

function isStubBody(fn: Node): boolean {
  const body = fn.childForFieldName('body');
  const stmts = kids(body).filter((s) => s.type !== 'comment');
  if (stmts.length !== 1 || stmts[0].type !== 'expression_statement') return false;
  return kids(stmts[0])[0]?.type === 'ellipsis';
}

function functionUnit(fn: Node, hashNode: Node, ctx: Ctx, decorated: Node | null): Classification {
  let name = fn.childForFieldName('name')?.text ?? '<lambda>';
  if (decorated) {
    for (const e of decoratorExprs(decorated)) {
      const txt = e.type === 'call' ? e.childForFieldName('function')?.text : e.text;
      if ((txt === 'overload' || txt === 'typing.overload') && isStubBody(fn)) return { t: 'skip' };
      if (e.type === 'attribute') {
        const attr = e.childForFieldName('attribute')?.text;
        const obj = e.childForFieldName('object')?.text;
        if (obj === name && (attr === 'setter' || attr === 'deleter')) name = `${name}.${attr}`;
      }
    }
  }
  const inClass = ctx.mode === 'class';
  const kind = inClass ? (name === '__init__' ? 'constructor' : 'method') : 'function';
  return { t: 'units', units: [{ name, params: renderParams(fn), kind, hashNodes: [hashNode] }] };
}

function classContainer(cls: Node, outer: Node): Classification {
  return {
    t: 'container',
    ckind: 'class',
    name: cls.childForFieldName('name')?.text ?? '<class>',
    outerNode: outer,
    bodyNode: cls.childForFieldName('body'),
    triggerNodes: outer.type === 'decorated_definition' ? kids(outer).filter((c) => c.type === 'decorator') : [],
  };
}

function isDocstring(n: Node): boolean {
  return n.type === 'expression_statement' && kids(n).length === 1 && kids(n)[0].type === 'string';
}

function classify(node: Node, ctx: Ctx): Classification | null {
  const t = node.type;
  if (t === 'function_definition') return functionUnit(node, node, ctx, null);
  if (t === 'decorated_definition') {
    const def = node.childForFieldName('definition');
    if (def?.type === 'function_definition') return functionUnit(def, node, ctx, node);
    if (def?.type === 'class_definition') return classContainer(def, node);
    return ctx.mode === 'class' ? { t: 'classInit' } : null;
  }
  if (t === 'class_definition') return classContainer(node, node);
  if (ctx.mode === 'class') {
    if (isDocstring(node) || t === 'pass_statement') return { t: 'skip' };
    return { t: 'classInit' };
  }
  if (t === 'import_statement' || t === 'import_from_statement' || t === 'future_import_statement') {
    return { t: 'exclude' };
  }
  return null;
}

function normalizeString(n: Node): string {
  const start = kids(n).find((c) => c.type === 'string_start');
  const end = kids(n).find((c) => c.type === 'string_end');
  if (!start || !end) return n.text;
  const prefix = start.text.replace(/['"]/g, '').toLowerCase();
  const inner = n.text.slice(start.text.length, n.text.length - end.text.length);
  return `${prefix}"${inner}"`;
}

export const pythonSpec: LangSpec = {
  commentTypes: new Set(['comment']),
  functionLike: new Set(['lambda']),
  stringTypes: new Set(['string']),
  classify,
  normalizeString,
  isTrivialStatement: (n) => isDocstring(n) || n.type === 'pass_statement',
};
