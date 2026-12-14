import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Language as TsLanguage, Parser } from 'web-tree-sitter';
import type { Language } from './types.js';

const GRAMMAR_FILES: Record<Exclude<Language, 'angular-template'>, string> = {
  typescript: 'tree-sitter-typescript.wasm',
  tsx: 'tree-sitter-tsx.wasm',
  javascript: 'tree-sitter-javascript.wasm',
  java: 'tree-sitter-java.wasm',
  python: 'tree-sitter-python.wasm',
  csharp: 'tree-sitter-c_sharp.wasm',
  go: 'tree-sitter-go.wasm',
  rust: 'tree-sitter-rust.wasm',
  kotlin: 'tree-sitter-kotlin.wasm',
};

function grammarsDir(): string {
  const override = process.env.TESTCHIMP_CODE_COVERAGE_GRAMMARS;
  if (override) return override;
  let dir = dirname(fileURLToPath(import.meta.url));
  // dist/ -> package root; src/ during development.
  for (let i = 0; i < 4; i++) {
    const candidate = join(dir, 'grammars');
    if (existsSync(candidate)) return candidate;
    dir = resolve(dir, '..');
  }
  throw new Error('tree-sitter grammars not found; run `npm run grammars` or set TESTCHIMP_CODE_COVERAGE_GRAMMARS');
}

let initPromise: Promise<void> | null = null;
const parsers = new Map<string, Promise<Parser>>();

export async function getParser(lang: Exclude<Language, 'angular-template'>): Promise<Parser> {
  initPromise ??= Parser.init();
  await initPromise;
  let p = parsers.get(lang);
  if (!p) {
    p = (async () => {
      const language = await TsLanguage.load(join(grammarsDir(), GRAMMAR_FILES[lang]));
      const parser = new Parser();
      parser.setLanguage(language);
      return parser;
    })();
    parsers.set(lang, p);
  }
  return p;
}
