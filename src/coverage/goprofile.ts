import { posix } from 'node:path';
import { addLine, type CoverageByPath } from './lines.js';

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

/**
 * Maps a Go import-path file (`<module>/<rest>.go`, as written in a cover profile) to a repo
 * path. The longest matching module path wins (nested modules); a module matches only at a
 * `/` boundary. Returns null when no module matches or the mapped file isn't in `repoFiles`.
 */
export function makeGoImportPathResolver(
  mods: GoModule[],
  repoFiles: Set<string>,
): (importPathFile: string) => string | null {
  const sorted = [...mods].sort((a, b) => b.module.length - a.module.length);
  return (importPathFile) => {
    for (const m of sorted) {
      if (!importPathFile.startsWith(m.module + '/')) continue;
      const rest = importPathFile.slice(m.module.length + 1);
      const path = m.dir ? `${m.dir}/${rest}` : rest;
      return repoFiles.has(path) ? path : null;
    }
    return null;
  };
}

/** A block longer than this is a malformed profile line (a real Go function is far shorter): its range is cut here. */
const MAX_BLOCK_LINES = 100_000;

const PROFILE_LINE = /^(.+):(\d+)\.(\d+),(\d+)\.(\d+) (\d+) (\d+)$/;

/**
 * Go cover profile (`mode:` line, then `file:sl.sc,el.ec numStmts count`) to line coverage.
 * Every line of a block is executable; it is covered when any block touching it has count > 0.
 * Files `resolve` rejects (dependencies) are dropped; malformed lines are skipped.
 */
export function parseGoCoverProfile(text: string, resolve: (p: string) => string | null): CoverageByPath {
  const out: CoverageByPath = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('mode:')) continue;
    const m = PROFILE_LINE.exec(line);
    if (!m) continue;
    const start = Number(m[2]);
    const end = Number(m[4]);
    if (end < start) continue;
    const path = resolve(m[1]);
    if (path == null) continue;
    const covered = Number(m[7]) > 0;
    const last = Math.min(end, start + MAX_BLOCK_LINES - 1);
    for (let l = start; l <= last; l++) addLine(out, path, l, covered);
  }
  return out;
}
