import type { ScannedFile } from '../inventory.js';
import type { CoverageByPath } from './lines.js';

export type EvidenceSide = 'CLIENT' | 'SERVER';

export interface UnitEvidence {
  functionId: string;
  /** Body hash of the unit at the commit the coverage was measured on. */
  bodyHash: string;
  side: EvidenceSide;
  componentName: string;
  path: string;
  signature: string;
  /** Lines (relative to the unit's start) that the tool could measure. Never empty. */
  executableRelLines: number[];
  /** Subset of executableRelLines that ran. */
  coveredRelLines: number[];
}

export interface FileEvidence {
  units: UnitEvidence[];
  /**
   * Units in a file the collector reported on, but with no measurable line (tree-shaken, never
   * emitted, or the tool does not track them). Reported separately so they are not mistaken for
   * "ran zero lines".
   */
  unmeasured: string[];
  /** Covered paths with no inventory entry (out of scope, deleted, or scanned at another SHA). */
  unknownPaths?: string[];
}

/**
 * Evidence for the units of one file. `file` must be the inventory at the SAME commit the coverage
 * was measured on (the batch's build SHA), so line numbers line up and `bodyHash` reflects what ran.
 */
export function buildFileEvidence(file: ScannedFile, cov: CoverageByPath, side: EvidenceSide): FileEvidence {
  const lc = cov.get(file.path);
  const units: UnitEvidence[] = [];
  const unmeasured: string[] = [];
  if (!lc) return { units, unmeasured };
  for (const u of file.units) {
    const executableRelLines: number[] = [];
    const coveredRelLines: number[] = [];
    // Lines before the body (decorators, `def`, signature) run at import/definition time and say
    // nothing about the body. Keep them only when nothing else is measurable (one-liners).
    const rels = [...u.codeRelLines].sort((x, y) => x - y);
    const bodyRels = rels.filter((rel) => rel >= u.bodyStartRel && lc.executable.has(u.startLine + rel));
    const useRels = bodyRels.length ? bodyRels : rels;
    for (const rel of useRels) {
      const abs = u.startLine + rel;
      if (!lc.executable.has(abs)) continue;
      executableRelLines.push(rel);
      if (lc.covered.has(abs)) coveredRelLines.push(rel);
    }
    if (!executableRelLines.length) {
      unmeasured.push(u.functionId);
      continue;
    }
    units.push({
      functionId: u.functionId,
      bodyHash: u.bodyHash,
      side,
      componentName: file.componentName,
      path: file.path,
      signature: u.signature,
      executableRelLines,
      coveredRelLines,
    });
  }
  return { units, unmeasured };
}

/** Evidence for every scanned file the coverage touches. Files absent from `cov` are skipped. */
export function buildEvidence(files: Iterable<ScannedFile>, cov: CoverageByPath, side: EvidenceSide): FileEvidence {
  const all: FileEvidence = { units: [], unmeasured: [], unknownPaths: [] };
  const known = new Set<string>();
  for (const f of files) {
    known.add(f.path);
    if (!cov.has(f.path)) continue;
    const e = buildFileEvidence(f, cov, side);
    all.units.push(...e.units);
    all.unmeasured.push(...e.unmeasured);
  }
  for (const path of cov.keys()) if (!known.has(path)) all.unknownPaths!.push(path);
  return all;
}

/**
 * Union evidence for the same function across tests or runs. Executable lines are the union (they
 * can differ when different scripts instrument different parts); covered lines are the union.
 * Evidence with a different bodyHash is not merged: a function can only be merged with itself.
 */
export function mergeEvidence(list: UnitEvidence[]): UnitEvidence[] {
  const byKey = new Map<string, UnitEvidence>();
  for (const e of list) {
    const key = `${e.functionId}\n${e.bodyHash}\n${e.side}`;
    const cur = byKey.get(key);
    if (!cur) {
      byKey.set(key, { ...e, executableRelLines: [...e.executableRelLines], coveredRelLines: [...e.coveredRelLines] });
      continue;
    }
    cur.executableRelLines = union(cur.executableRelLines, e.executableRelLines);
    cur.coveredRelLines = union(cur.coveredRelLines, e.coveredRelLines);
  }
  return [...byKey.values()];
}

function union(a: number[], b: number[]): number[] {
  return [...new Set([...a, ...b])].sort((x, y) => x - y);
}
