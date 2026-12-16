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

/**
 * LCOV (`llvm-cov export -format=lcov`, Rust). Reads `SF:`, `DA:<line>,<count>[,<checksum>]` and
 * `end_of_record`; every other record (`FN`, `FNDA`, `FNF`, `FNH`, `LF`, `LH`, `BRDA`, `TN`) is
 * ignored. `SF:` paths are the build machine's absolute paths, so `resolve` maps them to repo
 * paths (null drops the record). A file may appear in several records (one per generic
 * instantiation): a line is covered if any `DA` for it has a count above 0. Malformed lines are
 * skipped.
 */
export interface FunctionHit {
  name: string;
  line: number;
  hits: number;
}

export interface ParsedReport {
  coverage: CoverageByPath;
  /** Present only when the report recorded function hits. A hit count of 0 means the function never ran. */
  functionHits: Map<string, FunctionHit[]>;
}

export function parseLcov(text: string, resolve: ResolvePath): CoverageByPath {
  return parseLcovReport(text, resolve).coverage;
}

export function parseLcovReport(text: string, resolve: ResolvePath): ParsedReport {
  const out: CoverageByPath = new Map();
  const functionHits = new Map<string, FunctionHit[]>();
  let path: string | null = null;
  const fnLines = new Map<string, number>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === 'end_of_record') {
      path = null;
      fnLines.clear();
    } else if (line.startsWith('SF:')) {
      const sf = line.slice(3).trim();
      path = sf ? resolve(sf) : null;
      fnLines.clear();
    } else if (path && line.startsWith('FN:')) {
      const comma = line.indexOf(',');
      if (comma < 0) continue;
      const lineNo = Number(line.slice(3, comma));
      const name = line.slice(comma + 1);
      if (Number.isInteger(lineNo) && lineNo >= 1 && name) fnLines.set(name, lineNo);
    } else if (path && line.startsWith('FNDA:')) {
      const comma = line.indexOf(',');
      if (comma < 0) continue;
      const hits = Number(line.slice(5, comma));
      const name = line.slice(comma + 1);
      const lineNo = fnLines.get(name);
      if (!name || lineNo == null || Number.isNaN(hits)) continue;
      const list = functionHits.get(path) ?? [];
      list.push({ name, line: lineNo, hits });
      functionHits.set(path, list);
    } else if (path && line.startsWith('DA:')) {
      const parts = line.slice(3).split(',');
      if (parts.length < 2) continue;
      const lineNo = Number(parts[0]);
      const count = Number(parts[1]);
      if (!Number.isInteger(lineNo) || lineNo < 1 || Number.isNaN(count)) continue;
      addLine(out, path, lineNo, count > 0);
    }
  }
  return { coverage: out, functionHits };
}

/**
 * Istanbul `coverage-final.json`. Line hits come from `statementMap` start lines and the matching `s` count.
 * Function hits come from `f` when that map is present.
 */
export function parseIstanbulJson(json: string | any, resolve: ResolvePath): ParsedReport {
  const data = typeof json === 'string' ? JSON.parse(json) : json;
  const coverage: CoverageByPath = new Map();
  const functionHits = new Map<string, FunctionHit[]>();
  for (const [rawPath, file] of Object.entries<any>(data ?? {})) {
    const path = resolve(file?.path || rawPath);
    if (!path || !file) continue;
    const statements = file.statementMap ?? {};
    const counts = file.s ?? {};
    for (const [id, loc] of Object.entries<any>(statements)) {
      const line = Number(loc?.start?.line);
      if (!Number.isInteger(line) || line < 1) continue;
      addLine(coverage, path, line, Number(counts[id] ?? 0) > 0);
    }
    if (file.f && typeof file.f === 'object') {
      const hits: FunctionHit[] = [];
      for (const [id, fn] of Object.entries<any>(file.fnMap ?? {})) {
        const line = Number(fn?.decl?.start?.line ?? fn?.loc?.start?.line);
        if (!Number.isInteger(line) || line < 1) continue;
        hits.push({ name: String(fn?.name ?? id), line, hits: Number(file.f[id] ?? 0) });
      }
      if (hits.length) functionHits.set(path, hits);
    }
  }
  return { coverage, functionHits };
}

/**
 * A function whose hit count is 0 contributes no covered lines, even when its declaration line ran at import.
 * Lines that belong only to that function are dropped from `covered`. Shared lines stay covered when another
 * called function also owns them.
 */
/** Later reports can call a function the first report only imported. Keep the highest hit count per name and line. */
export function mergeFunctionHits(
  into: Map<string, FunctionHit[]>,
  from: Map<string, FunctionHit[]>,
): Map<string, FunctionHit[]> {
  for (const [path, hits] of from) {
    const cur = into.get(path) ?? [];
    const byKey = new Map<string, FunctionHit>();
    for (const hit of [...cur, ...hits]) {
      const key = `${hit.line}\0${hit.name}`;
      const prev = byKey.get(key);
      if (!prev || hit.hits > prev.hits) byKey.set(key, hit);
    }
    into.set(path, [...byKey.values()]);
  }
  return into;
}

export function applyFunctionHits(
  coverage: CoverageByPath,
  functionHits: Map<string, FunctionHit[]>,
  unitsByPath: Map<string, { startLine: number; endLine: number }[]>,
): CoverageByPath {
  for (const [path, hits] of functionHits) {
    const lc = coverage.get(path);
    const units = unitsByPath.get(path);
    if (!lc || !units?.length) continue;
    const calledLines = new Set<number>();
    const uncalled = new Set<number>();
    for (const unit of units) {
      const hit = hits.find((h) => h.line >= unit.startLine && h.line <= unit.endLine)
        ?? hits.find((h) => h.line === unit.startLine);
      if (!hit) continue;
      const target = hit.hits > 0 ? calledLines : uncalled;
      for (let line = unit.startLine; line <= unit.endLine; line++) target.add(line);
    }
    for (const line of uncalled) {
      if (!calledLines.has(line)) lc.covered.delete(line);
    }
  }
  return coverage;
}
