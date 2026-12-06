import { posix } from 'node:path';

export interface NormalizePathOptions {
  /** Absolute repo root. Absolute paths under it become repo-relative; others are dropped. */
  repoRoot?: string;
  /**
   * Container or foreign build path prefixes mapped to repo-relative prefixes (longest prefix wins),
   * e.g. `{ "/app": "services/scriptservice", "/src": "" }`.
   */
  pathMap?: Record<string, string>;
  /** Compare the root case-insensitively. Automatic for Windows drive-letter paths. */
  caseInsensitive?: boolean;
}

/** Bundler runtime and virtual sources, recognised on the RAW string only (before prefix stripping). */
const RAW_DROP = [/\[turbopack\]/, /^\(webpack\)/, /(^|\/)webpack\/(runtime|bootstrap)(\/|$)/, /<anonymous>/];

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const DRIVE = /^[A-Za-z]:\//;

/**
 * Turn a source path as seen in a source map or coverage report into a repo-relative POSIX path,
 * or null when it is not repo source (dependency, bundler runtime, outside the repo).
 *
 * Handles `webpack://ns/./x` (including `@scope/name` namespaces), `webpack-internal:///(layer)/./x`,
 * `turbopack://`, `file://` (including `file:///C:/x`), `[project]/x`, `/@fs/abs/x`, query/hash
 * suffixes, `./` and chunk-relative `../../x` segments, Windows drive letters and backslashes.
 */
export function normalizeSourcePath(raw: string, opts: NormalizePathOptions = {}): string | null {
  if (!raw) return null;
  // Strip query/hash before decoding, so an encoded `%3F` in a file name survives.
  let p = raw.replace(/\\/g, '/').replace(/[?#].*$/, '');
  p = safeDecode(p);
  if (RAW_DROP.some((re) => re.test(p))) return null;

  p = p.replace(/^webpack-internal:\/\/\//, '').replace(/^\([a-z-]+\)\//i, '');
  const wp = /^webpack:\/\/(.*)$/.exec(p);
  if (wp) {
    const rest = wp[1];
    const dot = rest.indexOf('/./');
    if (dot >= 0) p = rest.slice(dot + 3);
    else if (rest.startsWith('@')) p = rest.split('/').slice(2).join('/');
    else p = rest.split('/').slice(1).join('/');
  }
  p = p.replace(/^turbopack:\/\/\/?/, '');
  p = p.replace(/^ng:\/\/\/?/, '');
  // A served URL (vite, esbuild, plain http) is not a repo path; callers map it with their own knowledge of the repo.
  if (/^https?:\/\//i.test(p)) return null;
  p = p.replace(/^file:\/\//, '');
  p = p.replace(/^\/@fs\//, '/');
  p = p.replace(/^\[project\]\//, '');
  if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);

  let root = opts.repoRoot ? opts.repoRoot.replace(/\\/g, '/').replace(/\/+$/, '') : undefined;
  if (root && /^\/[A-Za-z]:\//.test(root)) root = root.slice(1);
  if (opts.pathMap) {
    const mapped = applyPathMap(p, opts.pathMap, opts.caseInsensitive);
    if (mapped !== null) {
      p = mapped;
    }
  }
  const isAbs = p.startsWith('/') || DRIVE.test(p);
  if (isAbs) {
    if (!root) return null;
    const norm = posix.normalize(p);
    const ci = opts.caseInsensitive ?? DRIVE.test(norm);
    const a = ci ? norm.toLowerCase() : norm;
    const r = ci ? root.toLowerCase() : root;
    if (a !== r && !a.startsWith(r + '/')) return null;
    p = norm.slice(root.length + 1);
  } else {
    p = posix.normalize(p);
  }
  p = p.replace(/^\.\//, '');
  if (!p || p === '.' || p === '..' || p.startsWith('../')) return null;
  if (/(^|\/)node_modules\//.test(p)) return null;
  return p;
}

/**
 * Rewrite `rawPath` using the longest matching prefix in `pathMap`. Returns a repo-relative path
 * when a prefix matches, or `null` when no entry matches.
 */
export function applyPathMap(
  rawPath: string,
  pathMap: Record<string, string> | undefined,
  caseInsensitive?: boolean,
): string | null {
  if (!pathMap) return null;
  let norm = rawPath.replace(/\\/g, '/');
  if (/^file:\/\//i.test(norm)) norm = norm.replace(/^file:\/\//i, '');
  if (/^\/[A-Za-z]:\//.test(norm)) norm = norm.slice(1);
  norm = posix.normalize(norm);
  const entries = Object.entries(pathMap)
    .map(([from, to]) => {
      let f = from.replace(/\\/g, '/').replace(/\/+$/, '');
      if (/^\/[A-Za-z]:\//.test(f)) f = f.slice(1);
      if (f) f = posix.normalize(f);
      const t = to.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      return [f, t] as const;
    })
    .filter(([f]) => f.length > 0)
    .sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of entries) {
    const ci = caseInsensitive ?? (DRIVE.test(norm) || DRIVE.test(from));
    const a = ci ? norm.toLowerCase() : norm;
    const f = ci ? from.toLowerCase() : from;
    if (a === f) {
      return to || '.';
    }
    if (a.startsWith(f + '/')) {
      const rest = norm.slice(from.length + 1);
      return to ? `${to}/${rest}` : rest;
    }
  }
  return null;
}

/** Merge component-level and collector-level `pathMap` (collector entries override component entries). */
export function mergePathMaps(
  componentMap?: Record<string, string>,
  collectorMap?: Record<string, string>,
): Record<string, string> | undefined {
  if (!componentMap && !collectorMap) return undefined;
  return { ...(componentMap ?? {}), ...(collectorMap ?? {}) };
}
