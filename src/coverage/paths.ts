import { posix } from 'node:path';

export interface NormalizePathOptions {
  /** Absolute repo root (POSIX). Absolute paths under it become repo-relative; others are dropped. */
  repoRoot?: string;
}

const DROP = [/(^|\/)node_modules\//, /\[turbopack\]/, /^\(webpack\)/, /^webpack\//, /<anonymous>/, /^\(?[a-z-]+\)?-internal/];

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Turn a source path as seen in a source map or coverage report into a repo-relative POSIX path,
 * or null when it is not repo source (dependency, bundler runtime, outside the repo).
 *
 * Handles `webpack://name/./x`, `webpack-internal:///(layer)/./x`, `turbopack://`, `file://`,
 * `[project]/x`, `/@fs/abs/x`, query/hash suffixes, `./` and chunk-relative `../../x` segments.
 */
export function normalizeSourcePath(raw: string, opts: NormalizePathOptions = {}): string | null {
  if (!raw) return null;
  let p = safeDecode(raw).replace(/\\/g, '/');
  p = p.replace(/[?#].*$/, '');

  p = p.replace(/^webpack-internal:\/\/\//, '').replace(/^\([a-z-]+\)\//i, '');
  p = p.replace(/^webpack:\/\/[^/]*\//, '');
  p = p.replace(/^turbopack:\/\/\/?/, '');
  p = p.replace(/^ng:\/\/\/?/, '');
  p = p.replace(/^file:\/\//, '');
  p = p.replace(/^\/@fs\//, '/');
  p = p.replace(/^\[project\]\//, '');

  if (DROP.some((re) => re.test(p))) return null;

  const root = opts.repoRoot ? opts.repoRoot.replace(/\\/g, '/').replace(/\/+$/, '') : undefined;
  if (p.startsWith('/')) {
    if (!root) return null;
    const norm = posix.normalize(p);
    if (norm !== root && !norm.startsWith(root + '/')) return null;
    p = norm.slice(root.length + 1);
  } else {
    p = posix.normalize(p);
  }
  p = p.replace(/^\.\//, '');
  if (!p || p === '.' || p.startsWith('../') || p === '..') return null;
  if (DROP.some((re) => re.test(p))) return null;
  return p;
}
