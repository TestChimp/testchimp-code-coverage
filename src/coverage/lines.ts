/** Line-level coverage of one source file. Lines are 1-based. */
export interface LineCoverage {
  /** Lines the tool can measure (had generated code, or appeared in the report). */
  executable: Set<number>;
  /** Subset of `executable` that ran. */
  covered: Set<number>;
}

export type CoverageByPath = Map<string, LineCoverage>;

export function emptyLineCoverage(): LineCoverage {
  return { executable: new Set(), covered: new Set() };
}

/** Union `from` into `into`: a line is covered if any input covered it. */
export function mergeCoverage(into: CoverageByPath, from: CoverageByPath): CoverageByPath {
  for (const [path, lc] of from) {
    const cur = into.get(path) ?? emptyLineCoverage();
    for (const l of lc.executable) cur.executable.add(l);
    for (const l of lc.covered) cur.covered.add(l);
    into.set(path, cur);
  }
  return into;
}

export function addLine(map: CoverageByPath, path: string, line: number, covered: boolean): void {
  let lc = map.get(path);
  if (!lc) map.set(path, (lc = emptyLineCoverage()));
  lc.executable.add(line);
  if (covered) lc.covered.add(line);
}
