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
  /** Skip scripts early (e.g. extensions, node internals). */
  includeScript?(script: V8Script): boolean;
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

function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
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
    if (!loaded) continue;
    const map = loaded.json.sections ? new FlattenMap(loaded.json, loaded.mapUrl) : new TraceMap(loaded.json, loaded.mapUrl);
    const states = offsetStates(script, src.length);
    const starts = lineStarts(src);

    // A source line is covered if any segment on it is covered, so accumulate before adding.
    const perFile = new Map<string, Map<number, boolean>>();
    eachMapping(map, (m) => {
      if (m.source == null || m.originalLine == null) return;
      const lineStart = starts[m.generatedLine - 1];
      if (lineStart === undefined) return;
      const offset = lineStart + m.generatedColumn;
      if (offset >= src.length) return;
      const st = states[offset];
      if (st === UNSET) return;
      let lines = perFile.get(m.source);
      if (!lines) perFile.set(m.source, (lines = new Map()));
      lines.set(m.originalLine, (lines.get(m.originalLine) ?? false) || st === COVERED);
    });
    for (const [source, lines] of perFile) {
      const path = opts.normalize(source, script);
      if (!path) continue;
      for (const [line, covered] of lines) addLine(out, path, line, covered);
    }
  }
  return out;
}
