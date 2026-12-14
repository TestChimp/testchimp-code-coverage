import { runEngine, type LangSpec } from './engine.js';
import { functionIdFor, hashTokens } from './hash.js';
import { getParser } from './parser.js';
import { csharpSpec } from './specs/csharp.js';
import { goSpec } from './specs/go.js';
import { javaSpec } from './specs/java.js';
import { jsFileInfo, jsSpec } from './specs/js.js';
import { pythonSpec } from './specs/python.js';
import { kotlinSpec } from './specs/kotlin.js';
import { rustSpec } from './specs/rust.js';
import type { FileInventory, Language, RawFileInventory, RawUnit } from './types.js';

const SPECS: Record<Exclude<Language, 'angular-template'>, LangSpec> = {
  typescript: jsSpec,
  tsx: jsSpec,
  javascript: jsSpec,
  java: javaSpec,
  python: pythonSpec,
  csharp: csharpSpec,
  go: goSpec,
  rust: rustSpec,
  kotlin: kotlinSpec,
};

/** Language from file extension. Returns null for files we don't scan. */
export function detectLanguage(path: string): Language | null {
  const p = path.toLowerCase();
  if (p.endsWith('.d.ts') || p.endsWith('.d.mts') || p.endsWith('.d.cts')) return null;
  if (p.endsWith('.component.html')) return 'angular-template';
  if (/\.(ts|mts|cts)$/.test(p)) return 'typescript';
  if (p.endsWith('.tsx')) return 'tsx';
  if (/\.(js|jsx|mjs|cjs)$/.test(p)) return 'javascript';
  if (p.endsWith('.java')) return 'java';
  if (p.endsWith('.py')) return 'python';
  if (p.endsWith('.cs')) return 'csharp';
  if (p.endsWith('.go')) return 'go';
  if (p.endsWith('.rs')) return 'rust';
  // `.kts` (Gradle build scripts) is never compiled into the module's classes, so it is not scanned.
  if (p.endsWith('.kt')) return 'kotlin';
  return null;
}

const GENERATED_GO = /^\/\/ Code generated .* DO NOT EDIT\.$/m;

/**
 * True when a Go file is generated: a `// Code generated … DO NOT EDIT.` line before the package
 * clause (the Go convention). Such files yield zero units.
 */
export function isGeneratedGo(content: string): boolean {
  const text = content.replace(/\r\n?/g, '\n');
  // Blank out block comments (newlines kept) so neither a marker nor `package` inside one counts.
  let header = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      header += text.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop;
    } else if (text.startsWith('//', i)) {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      header += text.slice(i, stop);
      i = stop;
    } else {
      header += text[i++];
    }
  }
  const pkg = /^[ \t]*package\s/m.exec(header);
  return GENERATED_GO.test(pkg ? header.slice(0, pkg.index) : header);
}

/** Angular external template: one `<template>` unit covering the file. */
function scanAngularTemplate(content: string): RawUnit[] {
  const withoutComments = content.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  const lines = withoutComments.split('\n');
  const codeRelLines = lines.map((l, i) => (l.trim() ? i : -1)).filter((i) => i >= 0);
  if (!codeRelLines.length) return [];
  const tokens = withoutComments.split(/(\s+|<|>|=)/).map((t) => t.trim()).filter(Boolean);
  let end = lines.length;
  while (end > 1 && !lines[end - 1].trim()) end--;
  return [
    {
      signature: '<template>',
      name: '<template>',
      kind: 'template',
      startLine: 1,
      endLine: end,
      codeRelLines,
      bodyStartRel: 0,
      bodyHash: hashTokens(tokens),
      packageName: null,
    },
  ];
}

/** Scan source text without attaching a path (cacheable by content / blob SHA). */
export async function scanRaw(language: Language, content: string, path?: string): Promise<RawFileInventory> {
  if (language === 'angular-template') {
    return { language, directive: null, edgeRuntime: false, units: scanAngularTemplate(content) };
  }
  if (language === 'go' && isGeneratedGo(content)) {
    return { language, directive: null, edgeRuntime: false, units: [] };
  }
  const parser = await getParser(language);
  const tree = parser.parse(content);
  if (!tree) throw new Error(`tree-sitter failed to parse ${language} source`);
  try {
    if (language === 'kotlin' && tree.rootNode.hasError) {
      // Newer syntax the grammar does not know (when guards, context parameters, `$$` strings) makes an
      // ERROR node that swallows the enclosing function and every later declaration in the file.
      console.warn(
        `testchimp-code-coverage: ${path ?? 'a Kotlin file'} has Kotlin syntax the parser does not support (for example a when guard, context parameters or $$ strings); its functions up to the first syntax error are scanned and the rest are skipped`,
      );
    }
    const units = runEngine(tree.rootNode, SPECS[language]);
    const info =
      language === 'java' || language === 'python' || language === 'csharp' || language === 'go' || language === 'rust' || language === 'kotlin'
        ? { directive: null, edgeRuntime: false }
        : jsFileInfo(tree.rootNode);
    return { language, ...info, units };
  } finally {
    tree.delete();
  }
}

/** Attach a repo-relative POSIX path: computes functionIds. */
export function attachPath(path: string, raw: RawFileInventory, packageName?: string | null): FileInventory {
  return {
    path,
    language: raw.language,
    directive: raw.directive,
    edgeRuntime: raw.edgeRuntime,
    units: raw.units.map((u) => ({
      ...u,
      packageName: u.packageName ?? packageName ?? null,
      functionId: functionIdFor(path, u.signature),
    })),
  };
}

/**
 * Scan one file's content. `path` must be repo-relative POSIX (it is part of every functionId).
 * Returns null when the file's language is not supported.
 */
export async function scanSource(
  path: string,
  content: string,
  opts: { language?: Language; packageName?: string | null } = {},
): Promise<FileInventory | null> {
  const language = opts.language ?? detectLanguage(path);
  if (!language) return null;
  return attachPath(path, await scanRaw(language, content, path), opts.packageName);
}
