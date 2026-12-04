import { FlattenMap, TraceMap, eachMapping } from '@jridgewell/trace-mapping';
import { addLine, type CoverageByPath } from './lines.js';
import { loadSourceMap, type MapIO } from './sourcemap.js';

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
    const src = await opts.getSource(script);
    if (src === undefined) continue;
    const loaded = await loadSourceMap(script.url, src, opts.io);
    if (!loaded) {
      const own = opts.identity?.(script) ?? null;
      if (own) identityLines(out, own, script, src, !!opts.unreportedAsUncovered);
      continue;
    }
    const map = loaded.json.sections ? new FlattenMap(loaded.json, loaded.mapUrl) : new TraceMap(loaded.json, loaded.mapUrl);
    const states = offsetStates(script, src.length);
    const depth = functionDepth(script, src.length);
    const starts = lineStarts(src);

    // Per source line, only the deepest-function segments count: an uncalled arrow on a line whose
    // module-level part ran is uncovered, and a line with only module-level code is judged by it.
    interface Acc { depth: number; covered: boolean }
    const perFile = new Map<string, Map<number, Acc>>();
    eachMapping(map, (m) => {
      if (m.source == null || m.originalLine == null) return;
      const lineStart = starts[m.generatedLine - 1];
      if (lineStart === undefined) return;
      const offset = lineStart + m.generatedColumn;
      if (offset >= src.length) return;
      const st = states[offset];
      if (st === UNSET) return;
      let lines = perFile.get(m.source);
      if (!lines) perFile.set(m.source, (lines = new Map<number, Acc>()));
      const d = depth[offset];
      const acc = lines.get(m.originalLine);
      if (!acc || d > acc.depth) lines.set(m.originalLine, { depth: d, covered: st === COVERED });
      else if (d === acc.depth && st === COVERED) acc.covered = true;
    });
    for (const [source, lines] of perFile) {
      const path = opts.normalize(source, script);
      if (!path) continue;
      for (const [line, a] of lines) addLine(out, path, line, a.covered);
    }
  }
  return out;
}


/** One source line per generated line: judged by the state at its first non-blank character. */
function identityLines(out: CoverageByPath, path: string, script: V8Script, src: string, unreportedAsUncovered = false): void {
  const states = offsetStates(script, src.length);
  const starts = lineStarts(src);
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : src.length;
    let o = starts[i];
    while (o < end && /\s/.test(src[o])) o++;
    if (o >= end) continue;
    const st = states[o];
    if (st === UNSET) {
      if (unreportedAsUncovered) addLine(out, path, i + 1, false);
      continue;
    }
    addLine(out, path, i + 1, st === COVERED);
  }
}
