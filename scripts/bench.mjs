// Cold-scan benchmark: node scripts/bench.mjs [repoDir] [commit]
// Scans every in-scope source file at a commit with an empty cache and reports throughput.
import { GitRepo, MemoryInventoryCache, inventoryAtCommit, makeScope } from '../dist/index.js';

const dir = process.argv[2] ?? process.cwd();
const commit = process.argv[3] ?? 'HEAD';
const repo = new GitRepo(dir);
const sha = await repo.resolveCommit(commit);
if (!sha) throw new Error(`cannot resolve ${commit} in ${dir}`);

const scope = makeScope([{ name: 'all', sourceRoots: [''] }]);
const t0 = performance.now();
const files = await inventoryAtCommit(repo, sha, { scope, cache: new MemoryInventoryCache() });
const ms = performance.now() - t0;
let units = 0;
for (const f of files.values()) units += f.units.length;
console.log(`${files.size} files, ${units} functions, ${(ms / 1000).toFixed(2)}s cold (${Math.round(files.size / (ms / 1000))} files/s)`);
