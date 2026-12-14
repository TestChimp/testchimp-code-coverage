import { posix } from 'node:path';

/** Cargo crates (Task R1). */

/** One `Cargo.toml` with a `[package]` table: its directory (repo-relative POSIX, '' at the root) and package name. */
export type RustCrate = { dir: string; name: string };

const TABLE_HEADER = /^\s*\[[^\]]*\]\s*(#.*)?$/;
const PACKAGE_HEADER = /^\s*\[\s*package\s*\]\s*(#.*)?$/;
const NAME_LINE = /^\s*name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(#.*)?$/;

/** `[package] name` of a manifest, or null (a workspace-only manifest, or no name). */
function packageName(toml: string): string | null {
  let inPackage = false;
  for (const line of toml.replace(/\r\n?/g, '\n').split('\n')) {
    if (PACKAGE_HEADER.test(line)) {
      inPackage = true;
    } else if (TABLE_HEADER.test(line)) {
      inPackage = false;
    } else if (inPackage) {
      const m = NAME_LINE.exec(line);
      if (m) return m[1] ?? m[2] ?? null;
    }
  }
  return null;
}

/**
 * Package name of every `Cargo.toml` among `files`. `read` returns a file's text, or null when it
 * can't be read. A manifest without `[package] name` (a workspace root) is not a crate and is skipped.
 */
export function readRustCrates(files: Iterable<string>, read: (path: string) => string | null): RustCrate[] {
  const out: RustCrate[] = [];
  for (const path of files) {
    if (path !== 'Cargo.toml' && !path.endsWith('/Cargo.toml')) continue;
    const text = read(path);
    if (text == null) continue;
    const name = packageName(text);
    if (!name) continue;
    const dir = posix.dirname(path);
    out.push({ dir: dir === '.' ? '' : dir, name });
  }
  return out;
}
