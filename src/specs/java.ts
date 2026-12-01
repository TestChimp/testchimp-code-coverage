import type { Node } from 'web-tree-sitter';
import { collapse, kids, type Classification, type Ctx, type LangSpec } from '../engine.js';

/** Java. See §3.3. Kotlin, Scala and Groovy are out of scope. */

const TYPES = new Set([
  'class_declaration',
  'interface_declaration',
  'enum_declaration',
  'record_declaration',
  'annotation_type_declaration',
]);

/** Declared type with annotations removed and generics erased: `@NotNull List<String>` -> `List`. */
export function eraseJavaType(s: string): string {
  let t = s.replace(/@[\w.]+(\s*\([^)]*\))?\s*/g, '');
  let prev = '';
  while (prev !== t) {
    prev = t;
    t = t.replace(/<[^<>]*>/g, '');
  }
  return collapse(t).replace(/\s+/g, '');
}

function renderParams(params: Node | null): string {
  const out: string[] = [];
  for (const p of kids(params)) {
    if (p.type === 'formal_parameter') {
      const t = p.childForFieldName('type');
      let s = eraseJavaType(t?.text ?? '?');
      const dims = p.childForFieldName('dimensions');
      if (dims) s += eraseJavaType(dims.text);
      out.push(s);
    } else if (p.type === 'spread_parameter') {
      const t = kids(p).find((c) => c.type !== 'modifiers' && c.type !== 'variable_declarator');
      out.push(`${eraseJavaType(t?.text ?? '?')}[]`);
    }
    // receiver_parameter and comments are not part of the signature
  }
  return out.join(',');
}

function typeContainer(node: Node): Classification {
  return {
    t: 'container',
    ckind: 'class',
    name: node.childForFieldName('name')?.text ?? '<anonymous>',
    outerNode: node,
    bodyNode: node.childForFieldName('body'),
  };
}

function classify(node: Node, ctx: Ctx): Classification | null {
  const t = node.type;
  if (ctx.mode !== 'class') {
    if (t === 'package_declaration' || t === 'import_declaration') return { t: 'exclude' };
    if (TYPES.has(t)) return typeContainer(node);
    return null;
  }
  if (TYPES.has(t)) return typeContainer(node);
  switch (t) {
    case 'method_declaration': {
      if (!node.childForFieldName('body')) return { t: 'skip' };
      const name = node.childForFieldName('name')?.text ?? '<method>';
      return {
        t: 'units',
        units: [{ name, params: renderParams(node.childForFieldName('parameters')), kind: 'method', hashNodes: [node] }],
      };
    }
    case 'constructor_declaration':
      return {
        t: 'units',
        units: [
          {
            name: '<init>',
            params: renderParams(node.childForFieldName('parameters')),
            kind: 'constructor',
            hashNodes: [node],
          },
        ],
      };
    case 'compact_constructor_declaration': {
      const rec = ctx.container;
      const params = rec?.type === 'record_declaration' ? renderParams(rec.childForFieldName('parameters')) : '';
      return { t: 'units', units: [{ name: '<init>', params, kind: 'constructor', hashNodes: [node] }] };
    }
    case 'static_initializer':
    case 'block':
    case 'enum_constant':
    case 'constant_declaration':
      return { t: 'classInit' };
    case 'field_declaration': {
      const hasInit = kids(node).some((d) => d.type === 'variable_declarator' && d.childForFieldName('value'));
      return hasInit ? { t: 'classInit' } : { t: 'skip' };
    }
    case 'enum_body_declarations':
      return { t: 'descend' };
    default:
      return { t: 'skip' };
  }
}

export const javaSpec: LangSpec = {
  commentTypes: new Set(['line_comment', 'block_comment']),
  functionLike: new Set(['lambda_expression']),
  stringTypes: new Set(),
  classify,
  packageOf(root) {
    const pkg = kids(root).find((c) => c.type === 'package_declaration');
    const id = kids(pkg).find((c) => c.type === 'scoped_identifier' || c.type === 'identifier');
    return id ? id.text.replace(/\s+/g, '') : null;
  },
};
