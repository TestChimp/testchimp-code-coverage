import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import picomatch from 'picomatch';
import { ensureJacocoCli, jacocoReportXml } from '../collectors/jacoco.js';
import { parseGoCoverProfile } from './goprofile.js';
import { mergeCoverage, type CoverageByPath } from './lines.js';
import {
  mergeFunctionHits,
  parseCoberturaXml,
  parseCoveragePyJson,
  parseIstanbulJson,
  parseJacocoXml,
  parseLcovReport,
  type ParsedReport,
  type ResolvePath,
} from './reports.js';

export type TestReportFormat =
  | 'jacoco-exec'
  | 'istanbul'
  | 'lcov'
  | 'coverage-py-json'
  | 'cobertura'
  | 'go-coverprofile';

export interface TestReportEntry {
  layers: string[];
  format: TestReportFormat;
  path: string;
  classesDirs?: string[];
  baseDir?: string;
}

const MTIME_SLACK_MS = 2000;
const SKIP_DIR = new Set(['node_modules', '.git']);

function fresh(file: string, startedAt: number): boolean {
  return statSync(file).mtimeMs + MTIME_SLACK_MS >= startedAt;
}

function walkFiles(dir: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIR.has(entry.name)) walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function directoryMatch(format: TestReportFormat | undefined, file: string): boolean {
  const name = basename(file);
  if (format === 'cobertura') return name.endsWith('.xml') && /cobertura|coverage/i.test(name);
  if (format === 'coverage-py-json') return name === 'coverage.json' || (name.endsWith('.json') && name.includes('coverage'));
  if (format === 'go-coverprofile') return name.endsWith('.out');
  if (format === 'istanbul') return name === 'coverage-final.json';
  if (format === 'lcov') return name === 'lcov.info' || name.endsWith('.info');
  if (format === 'jacoco-exec') return name.endsWith('.exec');
  return true;
}

/**
 * Files matching `pattern` that were modified after `startedAt`. Stale matches are ignored.
 * `pattern` may be a file, a directory, or a glob with `*` and `**`.
 * A directory returns the fresh report files of `format` under it.
 */
export function freshReportFiles(
  repoRoot: string,
  pattern: string,
  startedAt: number,
  format?: TestReportFormat,
): string[] {
  const abs = resolve(repoRoot, pattern);
  if (!pattern.includes('*')) {
    if (!existsSync(abs)) return [];
    const st = statSync(abs);
    if (st.isFile()) return fresh(abs, startedAt) ? [abs] : [];
    if (!st.isDirectory()) return [];
    return walkFiles(abs)
      .filter((file) => directoryMatch(format, file) && fresh(file, startedAt))
      .sort();
  }
  const normalized = pattern.replace(/\\/g, '/');
  const star = normalized.search(/\*/);
  const prefix = normalized.slice(0, star).replace(/\/+$/, '');
  const root = resolve(repoRoot, prefix || '.');
  if (!existsSync(root)) return [];
  const match = picomatch(normalized, { dot: true });
  const files = statSync(root).isDirectory() ? walkFiles(root) : [root];
  return files
    .filter((file) => {
      const rel = relative(repoRoot, file).split(sep).join('/');
      return match(rel) && fresh(file, startedAt);
    })
    .sort();
}

export function reportPathResolver(resolvePath: ResolvePath, baseDir: string | undefined, repoRoot: string): ResolvePath {
  if (!baseDir) return resolvePath;
  const base = resolve(repoRoot, baseDir);
  return (raw, sources) => {
    const direct = resolvePath(raw, sources);
    if (direct) return direct;
    if (raw.startsWith('/') || /^[A-Za-z]:[\\/]/.test(raw)) return null;
    return resolvePath(join(base, raw), sources);
  };
}

/** JaCoCo source paths as `package/File.java`, before any repo join. */
export function jacocoXmlSourcePaths(xml: string): string[] {
  const out: string[] = [];
  const tokens = xml.matchAll(/<package\b([^>]*)>|<sourcefile\b([^>]*?)\/?>/g);
  let pkg = '';
  for (const t of tokens) {
    if (t[0].startsWith('<package')) {
      const name = /(?:^|\s)name\s*=\s*"([^"]*)"/.exec(t[1] ?? '');
      pkg = name?.[1] ?? '';
    } else {
      const name = /(?:^|\s)name\s*=\s*"([^"]*)"/.exec(t[2] ?? '');
      if (name?.[1]) out.push(pkg ? `${pkg}/${name[1]}` : name[1]);
    }
  }
  return out;
}

export interface ReadTestReportOptions {
  /** Called with JaCoCo report paths before they are resolved, so a package index can read the candidates. */
  prepareResolve?: (reportPaths: string[]) => Promise<void>;
}

/**
 * Reads one report entry. Each JaCoCo exec file is converted on its own, then the line maps are merged,
 * because one combined report fails when two modules contain different classes with the same name.
 * The converted XML is written under the temp directory and removed afterwards.
 */
export async function readTestReport(
  repoRoot: string,
  entry: TestReportEntry,
  files: string[],
  resolvePath: ResolvePath,
  sourceRoots: string[],
  opts: ReadTestReportOptions = {},
): Promise<ParsedReport> {
  const resolveOne = reportPathResolver(resolvePath, entry.baseDir, repoRoot);
  if (entry.format === 'jacoco-exec') {
    const classes = (entry.classesDirs ?? [])
      .map((d) => resolve(repoRoot, d))
      .filter((d) => existsSync(d));
    if (!classes.length) throw new Error(`no classesDirs exist for ${entry.path}`);
    const jar = await ensureJacocoCli();
    const tmp = mkdtempSync(join(tmpdir(), 'testchimp-jacoco-'));
    try {
      const xmls: string[] = [];
      for (const [i, execFile] of files.entries()) {
        const xmlOut = join(tmp, `${i}.xml`);
        xmls.push(await jacocoReportXml(jar, execFile, classes, sourceRoots.map((r) => resolve(repoRoot, r)), xmlOut));
      }
      if (opts.prepareResolve) {
        await opts.prepareResolve(xmls.flatMap(jacocoXmlSourcePaths));
      }
      let coverage: CoverageByPath = new Map();
      for (const xml of xmls) coverage = mergeCoverage(coverage, parseJacocoXml(xml, resolveOne));
      return { coverage, functionHits: new Map() };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  if (entry.format === 'coverage-py-json') {
    let coverage: CoverageByPath = new Map();
    for (const file of files) coverage = mergeCoverage(coverage, parseCoveragePyJson(readFileSync(file, 'utf8'), resolveOne));
    return { coverage, functionHits: new Map() };
  }
  if (entry.format === 'cobertura') {
    let coverage: CoverageByPath = new Map();
    for (const file of files) coverage = mergeCoverage(coverage, parseCoberturaXml(readFileSync(file, 'utf8'), resolveOne));
    return { coverage, functionHits: new Map() };
  }
  if (entry.format === 'go-coverprofile') {
    let coverage: CoverageByPath = new Map();
    for (const file of files) {
      coverage = mergeCoverage(coverage, parseGoCoverProfile(readFileSync(file, 'utf8'), (p) => resolveOne(p)));
    }
    return { coverage, functionHits: new Map() };
  }
  if (entry.format === 'istanbul') {
    let coverage: CoverageByPath = new Map();
    const functionHits = new Map();
    for (const file of files) {
      const parsed = parseIstanbulJson(readFileSync(file, 'utf8'), resolveOne);
      coverage = mergeCoverage(coverage, parsed.coverage);
      mergeFunctionHits(functionHits, parsed.functionHits);
    }
    return { coverage, functionHits };
  }
  let coverage: CoverageByPath = new Map();
  const functionHits = new Map();
  for (const file of files) {
    const parsed = parseLcovReport(readFileSync(file, 'utf8'), resolveOne);
    coverage = mergeCoverage(coverage, parsed.coverage);
    mergeFunctionHits(functionHits, parsed.functionHits);
  }
  return { coverage, functionHits };
}
