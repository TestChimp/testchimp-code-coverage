import { posix } from 'node:path';

/** Go modules and (Task G2) Go cover profiles. */

/** One `go.mod`: its directory (repo-relative POSIX, '' at the root) and its module path. */
export type GoModule = { dir: string; module: string };

const MODULE_LINE = /^module\s+(\S+)/m;

/**
 * Module path of every `go.mod` among `files`. `read` returns a file's text, or null when it
 * can't be read. A `go.mod` without a `module` line is skipped.
 */
export function readGoModules(files: Iterable<string>, read: (path: string) => string | null): GoModule[] {
  const out: GoModule[] = [];
  for (const path of files) {
    if (path !== 'go.mod' && !path.endsWith('/go.mod')) continue;
    const text = read(path);
    if (text == null) continue;
    const m = MODULE_LINE.exec(text.replace(/\r\n?/g, '\n'));
    if (!m) continue;
    const module = m[1].replace(/^["`](.*)["`]$/, '$1');
    if (!module) continue;
    const dir = posix.dirname(path);
    out.push({ dir: dir === '.' ? '' : dir, module });
  }
  return out;
}
