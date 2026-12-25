import { posix } from 'node:path';
import type { InventoryCache } from './cache.js';
import { readGoModules, type GoModule } from './coverage/goprofile.js';
import { readRustCrates, type RustCrate } from './coverage/rustcrates.js';
import type { GitRepo } from './git.js';
import { attachPath, detectLanguage, scanRaw } from './scan.js';
import type { ScopeMatch } from './scope.js';
import { goPackageFor } from './specs/go.js';
import { rustPackageFor } from './specs/rust.js';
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

/** Go import path of each Go file, from the `go.mod` files in the tree at the commit. */
class GoPackages {
  private mods: GoModule[] | null = null;
  constructor(
    private repo: GitRepo,
    private tree: Map<string, string>,
  ) {}

  private async load(): Promise<GoModule[]> {
    if (this.mods) return this.mods;
    const files = [...this.tree.keys()].filter(
      (p) => (p === 'go.mod' || p.endsWith('/go.mod')) && !p.startsWith('vendor/') && !p.includes('/vendor/'),
    );
    const blobs = await this.repo.readBlobs(files.map((p) => this.tree.get(p)!));
    this.mods = readGoModules(files, (p) => blobs.get(this.tree.get(p)!) ?? null);
    return this.mods;
  }

  /** Import path; the file's directory when no `go.mod` is at or above it. */
  async nameFor(path: string): Promise<string | null> {
    const pkg = goPackageFor(path, await this.load());
    if (pkg) return pkg;
    const dir = posix.dirname(path);
    return dir === '.' ? null : dir;
  }
}

/** Rust crate module path of each Rust file, from the `Cargo.toml` files in the tree at the commit. */
class RustPackages {
  private crates: RustCrate[] | null = null;
  constructor(
    private repo: GitRepo,
    private tree: Map<string, string>,
  ) {}

  private async load(): Promise<RustCrate[]> {
    if (this.crates) return this.crates;
    const files = [...this.tree.keys()].filter(
      (p) => (p === 'Cargo.toml' || p.endsWith('/Cargo.toml')) && !p.startsWith('target/') && !p.includes('/target/'),
    );
    const blobs = await this.repo.readBlobs(files.map((p) => this.tree.get(p)!));
    this.crates = readRustCrates(files, (p) => blobs.get(this.tree.get(p)!) ?? null);
    return this.crates;
  }

  /** `crate::module::path`; null when no crate manifest is at or above the file. */
  async nameFor(path: string): Promise<string | null> {
    return rustPackageFor(path, await this.load());
  }
}

/** Keyed by the tree map `lsTree` caches per commit, so repeated calls at one commit read manifests once. */
const lookupsByTree = new WeakMap<Map<string, string>, { pkgs: PackageNames; goPkgs: GoPackages; rustPkgs: RustPackages }>();

function packageLookupsFor(repo: GitRepo, tree: Map<string, string>) {
  let l = lookupsByTree.get(tree);
  if (!l) {
    l = { pkgs: new PackageNames(repo, tree), goPkgs: new GoPackages(repo, tree), rustPkgs: new RustPackages(repo, tree) };
    lookupsByTree.set(tree, l);
  }
  return l;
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
      let raw: RawFileInventory;
      try {
        raw = await scanRaw(m.language, contents.get(m.blob) ?? '', m.path);
      } catch (e) {
        // One pathological file (for example nesting deep enough to overflow the stack) must not abort the scan.
        console.warn(`testchimp-code-coverage: could not scan ${m.path} (${(e as Error).message}); it is treated as having no functions`);
        raws.set(key, { language: m.language, directive: null, edgeRuntime: false, units: [] });
        continue;
      }
      raws.set(key, raw);
      opts.cache?.set(m.blob, m.language, raw);
    }
  }

  const { pkgs, goPkgs, rustPkgs } = packageLookupsFor(repo, tree);
  const out = new Map<string, ScannedFile>();
  for (const t of todo) {
    const raw = raws.get(`${t.language}:${t.blob}`)!;
    let packageName: string | null = null;
    if (JS_LANGS.has(t.language)) packageName = (await pkgs.nameFor(t.path)) ?? t.scope.component.name;
    else if (t.language === 'python') packageName = pythonPackage(t.path, t.scope.sourceRoot);
    else if (t.language === 'go') packageName = await goPkgs.nameFor(t.path);
    else if (t.language === 'rust') packageName = await rustPkgs.nameFor(t.path);
    out.set(t.path, { ...attachPath(t.path, raw, packageName), blobSha: t.blob, componentName: t.scope.component.name });
  }
  return out;
}
