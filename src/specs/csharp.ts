import type { Node } from 'web-tree-sitter';
import { allKids, collapse, kids, type Classification, type Ctx, type LangSpec, type UnitSpec } from '../engine.js';

/** C#. See §3.5. Razor (.cshtml/.razor) is out of scope. */

const TYPES = new Set([
  'class_declaration',
  'struct_declaration',
  'interface_declaration',
  'record_declaration',
  'record_struct_declaration',
  'enum_declaration',
]);
const KEEP_MODIFIERS = new Set(['ref', 'out', 'in', 'params']);

/** Generics and nullable markers stripped: `List<int>?` -> `List`. */
export function eraseCsType(s: string): string {
  let t = s;
  let prev = '';
  while (prev !== t) {
    prev = t;
    t = t.replace(/<[^<>]*>/g, '');
  }
  return collapse(t.replace(/\?/g, '')).replace(/\s+/g, '');
}

function renderParams(list: Node | null): string {
  if (!list) return '';
  const out: string[] = [];
  let pendingParams = false;
  const children = allKids(list);
  for (let i = 0; i < children.length; i++) {
    const c = children[i];
    if (!c.isNamed) {
      if (c.type === 'params') pendingParams = true;
      continue;
    }
    if (c.type === 'parameter') {
      const mods = kids(c)
        .filter((m) => m.type === 'modifier' || m.type === 'parameter_modifier')
        .map((m) => m.text)
        .filter((m) => KEEP_MODIFIERS.has(m));
      for (const k of allKids(c)) if (!k.isNamed && KEEP_MODIFIERS.has(k.type)) mods.push(k.type);
      const type = c.childForFieldName('type');
      out.push([...new Set(mods), eraseCsType(type?.text ?? '?')].join(' '));
      continue;
    }
    // Grammar quirk: `params T[] name` can appear as bare fields of the parameter list.
    if (list.fieldNameForChild(i) === 'type') {
      out.push(`${pendingParams ? 'params ' : ''}${eraseCsType(c.text)}`);
      pendingParams = false;
    }
  }
  return out.join(',');
}

function hasModifier(node: Node, mod: string): boolean {
  return kids(node).some((c) => c.type === 'modifier' && c.text === mod);
}

function accessorUnits(owner: string, node: Node): { units: UnitSpec[]; init: boolean } {
  const units: UnitSpec[] = [];
  const value = node.childForFieldName('value');
  if (value?.type === 'arrow_expression_clause') {
    units.push({ name: `${owner}.get`, params: null, kind: 'accessor', hashNodes: [node] });
    return { units, init: false };
  }
  for (const acc of kids(node.childForFieldName('accessors'))) {
    if (acc.type !== 'accessor_declaration' || !acc.childForFieldName('body')) continue;
    const kw = allKids(acc).find((k) => ['get', 'set', 'init', 'add', 'remove'].includes(k.type));
    units.push({ name: `${owner}.${kw?.type ?? 'accessor'}`, params: null, kind: 'accessor', hashNodes: [acc] });
  }
  return { units, init: !!value };
}

function typeContainer(node: Node): Classification {
  return {
    t: 'container',
    ckind: 'class',
    name: node.childForFieldName('name')?.text ?? '<type>',
    outerNode: node,
    bodyNode: node.childForFieldName('body'),
  };
}

function classify(node: Node, ctx: Ctx): Classification | null {
  const t = node.type;
  if (ctx.mode !== 'class') {
    if (t === 'using_directive' || t === 'extern_alias_directive' || t === 'delegate_declaration') {
      return { t: 'exclude' };
    }
    if (t === 'file_scoped_namespace_declaration') {
      return { t: 'setNamespace', ns: node.childForFieldName('name')?.text.replace(/\s+/g, '') ?? '' };
    }
    if (t === 'namespace_declaration') {
      const name = node.childForFieldName('name')?.text.replace(/\s+/g, '') ?? '';
      return {
        t: 'container',
        ckind: 'namespace',
        name,
        outerNode: node,
        bodyNode: node.childForFieldName('body'),
        pushChain: false,
        ns: ctx.ns ? `${ctx.ns}.${name}` : name,
      };
    }
    if (TYPES.has(t)) return typeContainer(node);
    if (t === 'global_statement') return { t: 'opaque' };
    return null;
  }

  if (TYPES.has(t)) return typeContainer(node);
  const body = node.childForFieldName('body');
  const nameText = node.childForFieldName('name')?.text ?? '';
  switch (t) {
    case 'method_declaration':
      if (!body) return { t: 'skip' };
      return {
        t: 'units',
        units: [{ name: nameText, params: renderParams(node.childForFieldName('parameters')), kind: 'method', hashNodes: [node] }],
      };
    case 'constructor_declaration':
      if (hasModifier(node, 'static')) return { t: 'classInit' };
      return {
        t: 'units',
        units: [{ name: '.ctor', params: renderParams(node.childForFieldName('parameters')), kind: 'constructor', hashNodes: [node] }],
      };
    case 'destructor_declaration':
      return { t: 'units', units: [{ name: `~${nameText}`, params: '', kind: 'method', hashNodes: [node] }] };
    case 'operator_declaration':
    case 'conversion_operator_declaration': {
      if (!body) return { t: 'skip' };
      const children = allKids(node);
      const opIdx = children.findIndex((c) => c.type === 'operator');
      let op = '';
      if (t === 'operator_declaration') op = children[opIdx + 1]?.text ?? '';
      else {
        const kw = children.find((c) => c.type === 'implicit' || c.type === 'explicit')?.type ?? '';
        op = `${kw} ${eraseCsType(node.childForFieldName('type')?.text ?? '')}`.trim();
      }
      return {
        t: 'units',
        units: [{ name: `operator ${op}`, params: renderParams(node.childForFieldName('parameters')), kind: 'method', hashNodes: [node] }],
      };
    }
    case 'property_declaration':
    case 'event_declaration': {
      const { units, init } = accessorUnits(nameText, node);
      if (!units.length) return init ? { t: 'classInit' } : { t: 'skip' };
      return { t: 'units', units, classInit: init };
    }
    case 'indexer_declaration': {
      const owner = `this[${renderParams(node.childForFieldName('parameters'))}]`;
      const { units } = accessorUnits(owner, node);
      return units.length ? { t: 'units', units } : { t: 'skip' };
    }
    case 'field_declaration':
    case 'event_field_declaration': {
      const decl = kids(node).find((c) => c.type === 'variable_declaration');
      const hasInit = kids(decl).some((d) => d.type === 'variable_declarator' && kids(d).length > 1);
      return hasInit ? { t: 'classInit' } : { t: 'skip' };
    }
    default:
      return { t: 'skip' };
  }
}

export const csharpSpec: LangSpec = {
  commentTypes: new Set(['comment']),
  functionLike: new Set(['lambda_expression', 'anonymous_method_expression', 'local_function_statement']),
  stringTypes: new Set(),
  classify,
};
