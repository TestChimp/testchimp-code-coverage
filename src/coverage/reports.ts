import { addLine, type CoverageByPath } from './lines.js';

/**
 * Maps a path as written in a report to a repo-relative path, or null to drop it. `sources` are the
 * Cobertura `<source>` roots, which relative `filename`s are relative to (coverage.py).
 */
export type ResolvePath = (reportPath: string, sources?: string[]) => string | null;

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (let m = re.exec(tag); m; m = re.exec(tag)) out[m[1]] = unescapeXml(m[2] ?? m[3] ?? '');
  return out;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * JaCoCo XML (`jacococli report --xml`). A line is executable if it has instructions
 * (`mi + ci > 0`) and covered if any instruction ran (`ci > 0`), so lambda lines with mixed
 * missed/covered instructions count as covered. Report paths are `package/File.java`;
 * `resolve` maps them to repo paths (typically by trying each configured source root).
 */
export function parseJacocoXml(xml: string, resolve: ResolvePath): CoverageByPath {
  const out: CoverageByPath = new Map();
  const tokens = xml.matchAll(/<package\b([^>]*)>|<sourcefile\b([^>]*?)(\/?)>|<\/sourcefile>|<line\b([^>]*?)\/?>/g);
  let pkg = '';
  let file: string | null = null;
  let skip = false;
  for (const t of tokens) {
    if (t[0].startsWith('<package')) {
      pkg = attrs(t[1]).name ?? '';
    } else if (t[0].startsWith('<sourcefile')) {
      const name = attrs(t[2]).name ?? '';
      file = resolve(pkg ? `${pkg}/${name}` : name);
      skip = file === null;
      if (t[3] === '/') file = null;
    } else if (t[0] === '</sourcefile>') {
      file = null;
    } else if (file && !skip) {
      const a = attrs(t[4]);
      const nr = Number(a.nr);
      const mi = Number(a.mi ?? 0);
      const ci = Number(a.ci ?? 0);
      if (nr > 0 && mi + ci > 0) addLine(out, file, nr, ci > 0);
    }
  }
  return out;
}

/**
 * Cobertura XML (dotnet-coverage, `coverage xml`). `<class filename>` may be absolute (dotnet) or
 * relative to a `<source>` root (coverage.py); `resolve` handles both. Lines repeat per method and
 * class, so hits are OR-ed.
 */
export function parseCoberturaXml(xml: string, resolve: ResolvePath): CoverageByPath {
  const out: CoverageByPath = new Map();
  const sources = [...xml.matchAll(/<source>([^<]*)<\/source>/g)].map((m) => unescapeXml(m[1].trim())).filter(Boolean);
  const tokens = xml.matchAll(/<class\b([^>]*?)(\/?)>|<\/class>|<line\b([^>]*?)\/?>/g);
  let file: string | null = null;
  for (const t of tokens) {
    if (t[0].startsWith('<class')) {
      const filename = attrs(t[1]).filename;
      file = filename ? resolve(filename, sources) : null;
      if (t[2] === '/') file = null;
    } else if (t[0] === '</class>') {
      file = null;
    } else if (file) {
      const a = attrs(t[3]);
      const nr = Number(a.number);
      if (nr > 0) addLine(out, file, nr, Number(a.hits ?? 0) > 0);
    }
  }
  return out;
}

/** coverage.py `coverage json`: `files[path].executed_lines` and `missing_lines`. */
export function parseCoveragePyJson(json: string | any, resolve: ResolvePath): CoverageByPath {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  const out: CoverageByPath = new Map();
  for (const [rawPath, f] of Object.entries<any>(data.files ?? {})) {
    const path = resolve(rawPath);
    if (!path) continue;
    for (const l of f.executed_lines ?? []) addLine(out, path, l, true);
    for (const l of f.missing_lines ?? []) addLine(out, path, l, false);
  }
  return out;
}
