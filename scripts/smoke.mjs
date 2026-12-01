import { readFileSync } from 'node:fs';
import { scanSource } from '../dist/index.js';

for (const file of process.argv.slice(2)) {
  const inv = await scanSource(file.split('/').pop(), readFileSync(file, 'utf8'));
  console.log(`== ${file} (${inv?.language}) directive=${inv?.directive} edge=${inv?.edgeRuntime}`);
  for (const u of inv?.units ?? []) {
    console.log(`  ${u.kind.padEnd(10)} ${String(u.startLine).padStart(3)}-${String(u.endLine).padEnd(3)} ${u.signature}  [pkg=${u.packageName}] ${u.bodyHash.slice(0, 8)}`);
  }
}
