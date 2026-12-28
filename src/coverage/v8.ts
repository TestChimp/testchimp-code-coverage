import { FlattenMap, TraceMap, eachMapping } from '@jridgewell/trace-mapping';
import { addLine, type CoverageByPath } from './lines.js';
import { loadSourceMap, type LoadedMap, type MapIO } from './sourcemap.js';

/** One entry of `Profiler.takePreciseCoverage().result` (Chrome DevTools Protocol). */
export interface V8Script {
  url: string;
  scriptId?: string;
  functions: {
    functionName?: string;
    isBlockCoverage?: boolean;
    ranges: { startOffset: number; endOffset: number; count: number }[];
  }[];
}

export interface V8ConvertOptions {
  /** Script text by URL. Return undefined to skip the script. */
  getSource(script: V8Script): string | undefined | Promise<string | undefined>;
  io: MapIO;
  /** Map a resolved source path from the map to a repo-relative path, or null to drop it. */
  normalize(resolvedSource: string, script: V8Script): string | null;
  /**
   * Repo path for a script that has no source map and IS the source (plain JavaScript run as written). Lines then
   * map one to one. Return null to skip the script.
   */
  identity?(script: V8Script): string | null;
  /** Skip scripts early (e.g. extensions, node internals). */
  includeScript?(script: V8Script): boolean;
  /**
   * For a collector that attached after the program started: V8 then never reports functions that were not called
   * since, so code with no report is treated as not executed instead of unmeasured. Applies to scripts without a
   * source map. Code that only ran at startup reads as not executed too.
   */
  unreportedAsUncovered?: boolean;
  /**
   * Reuse each script's source-map work across calls, keyed by `scriptId` (scripts without one are not
   * cached). Every script with a given id must have the same text and URL, and `normalize` / `identity`
   * must give the same answers for it, since their results are cached too.
   */
  prepCache?: V8PrepCache;
}

/** What converting a script needs that depends only on the script text, not on which code ran. */
interface PreparedScript {
  length: number;
  /** Mapped scripts: per mapping segment inside the script, in generated order. */
  segOffset?: Int32Array;
  segSource?: Int32Array;
  segLine?: Int32Array;
  /** Repo path per map source index. */
  sourcePaths?: string[];
  /** Scripts without a map that are their own source. */
  identityPath?: string;
  /** Offset of each line's first non-blank character, -1 for a blank line. */
  lineFirst?: Int32Array;
}

export type V8PrepCache = Map<string, PreparedScript | null>;

export function createV8PrepCache(): V8PrepCache {
  return new Map();
}

const UNSET = 0;
const COVERED = 1;
const UNCOVERED = 2;

/**
 * Paint a per-offset state for the script. Larger ranges first so inner ranges override: V8 block
 * coverage nests, and the innermost range wins (a count-0 block inside a called function is uncovered).
 */
export function offsetStates(script: V8Script, length: number): Uint8Array {
  const states = new Uint8Array(length);
  const ranges: { s: number; e: number; c: number }[] = [];
  for (const fn of script.functions) {
    for (const r of fn.ranges) ranges.push({ s: r.startOffset, e: r.endOffset, c: r.count });
  }
  ranges.sort((a, b) => b.e - b.s - (a.e - a.s) || a.s - b.s);
  for (const r of ranges) {
    states.fill(r.c > 0 ? COVERED : UNCOVERED, Math.max(0, r.s), Math.min(r.e, length));
  }
  return states;
}

/** Offsets at which each line starts. Source maps and V8 break lines at \n, \r, \r\n, U+2028, U+2029. */
export function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 10 || c === 0x2028 || c === 0x2029) starts.push(i + 1);
    else if (c === 13) {
      if (src.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    }
  }
  return starts;
}

/**
 * Function nesting depth at each offset (number of function ranges containing it). Module-level
 * wiring (export tables, hoisting) sits in an outer function and says nothing about whether a
 * nested function's body ran, so each source line is judged by its deepest segments only.
 */
export function functionDepth(script: V8Script, length: number): Uint16Array {
  const diff = new Int32Array(length + 1);
  for (const f of script.functions) {
    const r = f.ranges[0];
    if (!r) continue;
    diff[Math.max(0, r.startOffset)]++;
    diff[Math.min(r.endOffset, length)]--;
  }
  const depth = new Uint16Array(length);
  let cur = 0;
  for (let i = 0; i < length; i++) {
    cur += diff[i];
    depth[i] = cur;
  }
  return depth;
}

/**
 * Convert V8 precise coverage to line coverage of the original sources. A source line is executable
 * if any source-map segment points at it and covered if any such segment starts in covered code.
 * Scripts without a source map or source are skipped (they cannot be tied to repo files).
 */
export async function v8ToLines(scripts: V8Script[], opts: V8ConvertOptions): Promise<CoverageByPath> {
  const out: CoverageByPath = new Map();
  for (const script of scripts) {
    if (opts.includeScript && !opts.includeScript(script)) continue;
    const key = opts.prepCache && script.scriptId != null ? script.scriptId : undefined;
    let prep: PreparedScript | null | undefined = key !== undefined ? opts.prepCache!.get(key) : undefined;
    if (prep === undefined) {
      prep = await prepareScript(script, opts);
      if (key !== undefined) opts.prepCache!.set(key, prep);
    }
    if (!prep) continue;
    if (prep.identityPath) identityLines(out, prep, script, !!opts.unreportedAsUncovered);
    else mappedLines(out, prep, script);
  }
  return out;
}

async function prepareScript(script: V8Script, opts: V8ConvertOptions): Promise<PreparedScript | null> {
  const src = await opts.getSource(script);
  if (src === undefined) return null;
  let loaded: LoadedMap | null;
  try {
    loaded = await loadSourceMap(script.url, src, opts.io);
  } catch {
    // A map that is there but cannot be read says nothing about this script; the other scripts still count.
    return null;
  }
  const starts = lineStarts(src);
  if (!loaded) {
    const own = opts.identity?.(script) ?? null;
    if (!own) return null;
    const lineFirst = new Int32Array(starts.length);
    for (let i = 0; i < starts.length; i++) {
      const end = i + 1 < starts.length ? starts[i + 1] : src.length;
      let o = starts[i];
      while (o < end && /\s/.test(src[o])) o++;
      lineFirst[i] = o < end ? o : -1;
    }
    return { length: src.length, identityPath: own, lineFirst };
  }
  const sourceIndex = new Map<string, number>();
  const sources: string[] = [];
  const offsets: number[] = [];
  const sourceIds: number[] = [];
  const lines: number[] = [];
  try {
    const map = loaded.json.sections ? new FlattenMap(loaded.json, loaded.mapUrl) : new TraceMap(loaded.json, loaded.mapUrl);
    eachMapping(map, (m) => {
      if (m.source == null || m.originalLine == null) return;
      const lineStart = starts[m.generatedLine - 1];
      if (lineStart === undefined) return;
      const offset = lineStart + m.generatedColumn;
      if (offset >= src.length) return;
      let si = sourceIndex.get(m.source);
      if (si === undefined) {
        si = sources.length;
        sources.push(m.source);
        sourceIndex.set(m.source, si);
      }
      offsets.push(offset);
      sourceIds.push(si);
      lines.push(m.originalLine);
    });
  } catch {
    return null;
  }
  const paths = sources.map((s) => opts.normalize(s, script));
  const keep: number[] = [];
  for (let i = 0; i < offsets.length; i++) if (paths[sourceIds[i]]) keep.push(i);
  return {
    length: src.length,
    segOffset: Int32Array.from(keep, (i) => offsets[i]),
    segSource: Int32Array.from(keep, (i) => sourceIds[i]),
    segLine: Int32Array.from(keep, (i) => lines[i]),
    sourcePaths: paths.map((p) => p ?? ''),
  };
}

function mappedLines(out: CoverageByPath, prep: PreparedScript, script: V8Script): void {
  const states = offsetStates(script, prep.length);
  const depth = functionDepth(script, prep.length);
  const segOffset = prep.segOffset!;
  const segSource = prep.segSource!;
  const segLine = prep.segLine!;
  // Per source line, only the deepest-function segments count: an uncalled arrow on a line whose
  // module-level part ran is uncovered, and a line with only module-level code is judged by it.
  interface Acc { depth: number; covered: boolean }
  const perFile = new Map<number, Map<number, Acc>>();
  for (let i = 0; i < segOffset.length; i++) {
    const offset = segOffset[i];
    const st = states[offset];
    if (st === UNSET) continue;
    let lines = perFile.get(segSource[i]);
    if (!lines) perFile.set(segSource[i], (lines = new Map<number, Acc>()));
    const d = depth[offset];
    const line = segLine[i];
    const acc = lines.get(line);
    if (!acc || d > acc.depth) lines.set(line, { depth: d, covered: st === COVERED });
    else if (d === acc.depth && st === COVERED) acc.covered = true;
  }
  for (const [si, lines] of perFile) {
    const path = prep.sourcePaths![si];
    for (const [line, a] of lines) addLine(out, path, line, a.covered);
  }
}

/** One source line per generated line: judged by the state at its first non-blank character. */
function identityLines(out: CoverageByPath, prep: PreparedScript, script: V8Script, unreportedAsUncovered = false): void {
  const states = offsetStates(script, prep.length);
  const path = prep.identityPath!;
  const lineFirst = prep.lineFirst!;
  for (let i = 0; i < lineFirst.length; i++) {
    const o = lineFirst[i];
    if (o < 0) continue;
    const st = states[o];
    if (st === UNSET) {
      if (unreportedAsUncovered) addLine(out, path, i + 1, false);
      continue;
    }
    addLine(out, path, i + 1, st === COVERED);
  }
}
