/**
 * JaCoCo names a source file after the class package, never the folder: `<package name="com/acme/billing">`
 * with `<sourcefile name="Mismatch.kt">`. Kotlin (and, less often, Java) lets the folder differ from the
 * `package` line, so a report path cannot always be joined onto a source root. These helpers pick the repo
 * file by its declared package instead.
 */

const PACKAGE_RE = /^\s*package\s+([\w.]+)/m;
const PACKAGE_SCAN_LINES = 50;

/**
 * The package declared by a `.kt` or `.java` file: the first `package` line within the first 50 lines (Kotlin
 * allows `@file:` annotations, comments and a trailing `;` around it). A file without one is in the default
 * package, which is `''`. `null` is only for content that could not be read.
 */
export function readJvmPackage(content: string | null | undefined): string | null {
  if (typeof content !== 'string') return null;
  const head = content.split(/\r\n|\r|\n/, PACKAGE_SCAN_LINES).join('\n');
  const m = PACKAGE_RE.exec(head);
  return m ? m[1] : '';
}

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/**
 * `reportPath` is `com/acme/orders/Foo.kt`, built from the class package. `candidates` are the repo files under
 * the component roots whose base name is `Foo.kt`. Returns the one candidate that declares `com.acme.orders`
 * (a report path with no `/` is the default package, `''`), or null when none or more than one does.
 */
export interface JvmPackageIndex {
  prepare(reportPaths: string[]): Promise<void>;
  lookup(reportPath: string): string | null;
}

/**
 * Resolves JaCoCo report paths whose folder differs from the class package. `read` returns file contents
 * at the build commit.
 */
export function createJvmPackageIndex(
  roots: string[],
  repoFiles: Set<string>,
  read: (paths: string[]) => Promise<Map<string, string>>,
): JvmPackageIndex {
  const byName = new Map<string, string[]>();
  for (const f of repoFiles) {
    if (!/\.(kt|java)$/.test(f) || !roots.some((r) => underRoot(f, r))) continue;
    const name = f.slice(f.lastIndexOf('/') + 1);
    const list = byName.get(name);
    if (list) list.push(f);
    else byName.set(name, [f]);
  }
  const packages = new Map<string, string | null>();
  const decisions = new Map<string, string | null>();
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\/+/, '');
  return {
    async prepare(reportPaths) {
      const wanted = [...new Set(reportPaths.map(norm))].filter((p) => /\.(kt|java)$/.test(p));
      const need = new Set<string>();
      for (const p of wanted) {
        for (const f of byName.get(p.slice(p.lastIndexOf('/') + 1)) ?? []) {
          if (!packages.has(f)) need.add(f);
        }
      }
      if (need.size) {
        const got = await read([...need]);
        for (const f of need) packages.set(f, readJvmPackage(got.get(f)));
      }
      for (const p of wanted) {
        const cands = byName.get(p.slice(p.lastIndexOf('/') + 1)) ?? [];
        decisions.set(p, resolveJvmSourceByPackage(p, cands, (f) => packages.get(f) ?? null));
      }
    },
    lookup(reportPath) {
      return decisions.get(norm(reportPath)) ?? null;
    },
  };
}

function underRoot(file: string, root: string): boolean {
  const r = root.replace(/\/+$/, '');
  return !r || r === '.' || file === r || file.startsWith(r + '/');
}

export function resolveJvmSourceByPackage(
  reportPath: string,
  candidates: string[],
  readPackage: (path: string) => string | null,
): string | null {
  const rp = reportPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const slash = rp.lastIndexOf('/');
  const wanted = slash < 0 ? '' : rp.slice(0, slash).replace(/\//g, '.');
  const name = baseName(rp);
  let found: string | null = null;
  for (const c of candidates) {
    if (baseName(c) !== name) continue;
    if (readPackage(c) !== wanted) continue;
    if (found !== null) return null;
    found = c;
  }
  return found;
}
