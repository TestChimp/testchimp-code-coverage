// Copies the tree-sitter WASM grammars from the (dev-only) grammar packages into ./grammars,
// so the published package needs no native grammar packages at runtime.
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'grammars');
mkdirSync(out, { recursive: true });

const grammars = [
  ['tree-sitter-typescript', 'tree-sitter-typescript.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-tsx.wasm'],
  ['tree-sitter-javascript', 'tree-sitter-javascript.wasm'],
  ['tree-sitter-java', 'tree-sitter-java.wasm'],
  ['tree-sitter-python', 'tree-sitter-python.wasm'],
  ['tree-sitter-c-sharp', 'tree-sitter-c_sharp.wasm'],
  ['tree-sitter-go', 'tree-sitter-go.wasm'],
  ['tree-sitter-rust', 'tree-sitter-rust.wasm'],
  ['@tree-sitter-grammars/tree-sitter-kotlin', 'tree-sitter-kotlin.wasm'],
];

for (const [pkg, file] of grammars) {
  const pkgDir = dirname(require.resolve(`${pkg}/package.json`));
  const src = join(pkgDir, file);
  if (!existsSync(src)) {
    console.error(`Missing grammar ${src}. Run npm install.`);
    process.exit(1);
  }
  copyFileSync(src, join(out, file));
}
console.log(`Copied ${grammars.length} grammars to ${out}`);
