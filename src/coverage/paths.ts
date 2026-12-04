import { posix } from 'node:path';

export interface NormalizePathOptions {
  /** Absolute repo root. Absolute paths under it become repo-relative; others are dropped. */
  repoRoot?: string;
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
