import picomatch from 'picomatch';

/** Which files belong to which component. See §3.1 default excludes. */

export const DEFAULT_EXCLUDES = [
  '**/*.test.*',
  '**/*.spec.*',
  '**/__tests__/**',
  '**/test/**',
  '**/tests/**',
  '**/src/test/**',
  '**/e2e/**',
  '**/*.d.ts',
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/.next/**',
  '**/obj/**',
  '**/bin/**',
  '**/*.g.cs',
  '**/*.generated.*',
  '**/migrations/**',
  '**/__generated__/**',
  '**/*.min.js',
  '**/*_test.go',
  '**/vendor/**/*.go',
  '**/testdata/**/*.go',
  // Rust (`**/tests/**` above already covers its integration tests). Scoped to .rs: `target`,
  // `benches` and `examples` are ordinary package names elsewhere.
  '**/target/**/*.rs',
  '**/benches/**/*.rs',
  '**/examples/**/*.rs',
  '**/build.rs',
];

export interface ComponentScope {
  name: string;
  sourceRoots: string[];
  exclude?: string[];
}

export function normalizeRoot(root: string): string {
  const r = root.replace(/\\/g, '/').replace(/^\.\/?/, '').replace(/\/+$/, '');
  return r === '.' ? '' : r;
}

export function underRoot(path: string, root: string): boolean {
  const r = normalizeRoot(root);
  return r === '' || path === r || path.startsWith(`${r}/`);
}

export interface ScopeMatch {
  component: ComponentScope;
  /** The longest matching source root (used for Python package names). */
  sourceRoot: string;
}

/** Build a function mapping a repo-relative path to the first component that owns it. */
export function makeScope(
  components: ComponentScope[],
  opts: { useDefaultExcludes?: boolean } = {},
): (path: string) => ScopeMatch | null {
  const prepared = components.map((c) => ({
    c,
    roots: c.sourceRoots.map(normalizeRoot),
    excluded: picomatch([...(opts.useDefaultExcludes === false ? [] : DEFAULT_EXCLUDES), ...(c.exclude ?? [])], {
      dot: true,
    }),
  }));
  return (path: string) => {
    for (const { c, roots, excluded } of prepared) {
      const matching = roots.filter((r) => underRoot(path, r));
      if (!matching.length) continue;
      if (excluded(path)) return null;
      const sourceRoot = matching.sort((a, b) => b.length - a.length)[0];
      return { component: c, sourceRoot };
    }
    return null;
  };
}

export function allRoots(components: ComponentScope[]): string[] {
  const roots = components.flatMap((c) => c.sourceRoots.map(normalizeRoot));
  return roots.includes('') ? [] : [...new Set(roots)];
}
