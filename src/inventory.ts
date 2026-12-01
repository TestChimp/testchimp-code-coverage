import { posix } from 'node:path';
import type { InventoryCache } from './cache.js';
import type { GitRepo } from './git.js';
import { attachPath, detectLanguage, scanRaw } from './scan.js';
import type { ScopeMatch } from './scope.js';
import type { FileInventory, Language, RawFileInventory } from './types.js';

export interface ScannedFile extends FileInventory {
  blobSha: string;
  componentName: string;
}

export interface InventoryOptions {
  /** Restrict to these repo-relative paths (missing paths are ignored). Default: every file in scope. */
  paths?: Iterable<string>;
  /** Maps a path to its component; files without a component are skipped. */
  scope: (path: string) => ScopeMatch | null;
  cache?: InventoryCache | null;
}

const JS_LANGS = new Set<Language>(['typescript', 'tsx', 'javascript', 'angular-template']);

/** Nearest package.json `name` at or above each JS/TS file, read from git objects at the commit. */
class PackageNames {
  private names: Map<string, string | null> | null = null;
  constructor(
    private repo: GitRepo,
    private tree: Map<string, string>,
  ) {}

  private async load() {
    if (this.names) return this.names;
    const pkgs = [...this.tree.keys()].filter(
      (p) => (p === 'package.json' || p.endsWith('/package.json')) && !p.includes('node_modules/'),
    );
    const blobs = await this.repo.readBlobs(pkgs.map((p) => this.tree.get(p)!));
    this.names = new Map();
    for (const p of pkgs) {
      let name: string | null = null;
      try {
        name = JSON.parse(blobs.get(this.tree.get(p)!) ?? '{}').name ?? null;
      } catch {
        name = null;
      }
      this.names.set(posix.dirname(p) === '.' ? '' : posix.dirname(p), name);
    }
    return this.names;
  }

  async nameFor(path: string): Promise<string | null> {
    const names = await this.load();
    let dir = posix.dirname(path);
    for (;;) {
      const key = dir === '.' ? '' : dir;
      const n = names.get(key);
      if (n) return n;
      if (key === '') return null;
      dir = posix.dirname(dir);
    }
  }
}

function pythonPackage(path: string, sourceRoot: string): string | null {
  const rel = sourceRoot ? path.slice(sourceRoot.length + 1) : path;
  const dir = posix.dirname(rel);
  return dir === '.' ? null : dir.split('/').join('.');
}

/**
 * Scan files as they are at `sha` (git objects, never the working tree). Results are cached by
 * blob SHA, so unchanged files cost nothing across commits.
 */
export async function inventoryAtCommit(
  repo: GitRepo,
  sha: string,
  opts: InventoryOptions,
): Promise<Map<string, ScannedFile>> {
  const tree = await repo.lsTree(sha);
  const wanted = opts.paths ? [...new Set(opts.paths)] : [...tree.keys()];
  const todo: { path: string; blob: string; language: Language; scope: ScopeMatch }[] = [];
  for (const path of wanted) {
    const blob = tree.get(path);
    if (!blob) continue;
    const language = detectLanguage(path);
    if (!language) continue;
    const scope = opts.scope(path);
    if (!scope) continue;
    todo.push({ path, blob, language, scope });
  }

  const raws = new Map<string, RawFileInventory>();
  const missing: typeof todo = [];
  for (const t of todo) {
    const hit = opts.cache?.get(t.blob, t.language);
    if (hit) raws.set(`${t.language}:${t.blob}`, hit);
    else missing.push(t);
  }
  if (missing.length) {
    const contents = await repo.readBlobs(missing.map((m) => m.blob));
    for (const m of missing) {
      const key = `${m.language}:${m.blob}`;
      if (raws.has(key)) continue;
      const raw = await scanRaw(m.language, contents.get(m.blob) ?? '');
      raws.set(key, raw);
      opts.cache?.set(m.blob, m.language, raw);
    }
  }

  const pkgs = new PackageNames(repo, tree);
  const out = new Map<string, ScannedFile>();
  for (const t of todo) {
    const raw = raws.get(`${t.language}:${t.blob}`)!;
    let packageName: string | null = null;
    if (JS_LANGS.has(t.language)) packageName = (await pkgs.nameFor(t.path)) ?? t.scope.component.name;
    else if (t.language === 'python') packageName = pythonPackage(t.path, t.scope.sourceRoot);
    out.set(t.path, { ...attachPath(t.path, raw, packageName), blobSha: t.blob, componentName: t.scope.component.name });
  }
  return out;
}
