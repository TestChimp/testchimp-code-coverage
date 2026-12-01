import type { InventoryCache } from './cache.js';
import type { GitRepo } from './git.js';
import { inventoryAtCommit, type ScannedFile } from './inventory.js';
import { allRoots, makeScope, type ComponentScope } from './scope.js';
import type { Language, Unit, UnitKind } from './types.js';
import { SCANNER_VERSION } from './version.js';

/** Release change set: which functions changed between the prior release head and the release head. See §8. */

export type ChangeKind = 'NEW' | 'MODIFIED' | 'MOVED' | 'SIGNATURE_CHANGED';

export interface ChangedFunction {
  functionId: string;
  bodyHashHead: string;
  bodyHashPrior: string | null;
  changeKind: ChangeKind;
  /** For MOVED / SIGNATURE_CHANGED: the functionId it replaces at the prior commit. */
  linkedFunctionId: string | null;
  componentName: string;
  packageName: string | null;
  path: string;
  language: Language;
  signature: string;
  name: string;
  kind: UnitKind;
  startLine: number;
  endLine: number;
  executableLineCount: number;
  directive: string | null;
  edgeRuntime: boolean;
}

export interface DeletedFunction {
  functionId: string;
  componentName: string;
  path: string;
  signature: string;
  name: string;
  kind: UnitKind;
}

export interface ChangeSet {
  scannerVersion: string;
  headSha: string;
  priorSha: string | null;
  firstRelease: boolean;
  changed: ChangedFunction[];
  deleted: DeletedFunction[];
  /** Files scanned at head and prior, for diagnostics. */
  stats: { headFiles: number; priorFiles: number };
}

export interface ChangeSetOptions {
  repo: GitRepo;
  headSha: string;
  /** null or undefined: first release, every function at head counts as changed. */
  priorSha?: string | null;
  components: ComponentScope[];
  useDefaultExcludes?: boolean;
  cache?: InventoryCache | null;
}

interface Located {
  unit: Unit;
  file: ScannedFile;
}

function index(files: Map<string, ScannedFile>): Map<string, Located> {
  const m = new Map<string, Located>();
  for (const file of files.values()) for (const unit of file.units) m.set(unit.functionId, { unit, file });
  return m;
}

function changed(l: Located, kind: ChangeKind, prior: Located | null, linked: string | null): ChangedFunction {
  const { unit, file } = l;
  return {
    functionId: unit.functionId,
    bodyHashHead: unit.bodyHash,
    bodyHashPrior: prior?.unit.bodyHash ?? null,
    changeKind: kind,
    linkedFunctionId: linked,
    componentName: file.componentName,
    packageName: unit.packageName,
    path: file.path,
    language: file.language,
    signature: unit.signature,
    name: unit.name,
    kind: unit.kind,
    startLine: unit.startLine,
    endLine: unit.endLine,
    executableLineCount: unit.codeRelLines.length,
    directive: file.directive,
    edgeRuntime: file.edgeRuntime,
  };
}

export async function computeChangeSet(opts: ChangeSetOptions): Promise<ChangeSet> {
  const { repo, headSha, components, cache } = opts;
  const priorSha = opts.priorSha ?? null;
  const scope = makeScope(components, { useDefaultExcludes: opts.useDefaultExcludes });
  const firstRelease = !priorSha;

  let headFiles: Map<string, ScannedFile>;
  let priorFiles = new Map<string, ScannedFile>();
  if (firstRelease) {
    headFiles = await inventoryAtCommit(repo, headSha, { scope, cache });
  } else {
    const diffs = await repo.diff(priorSha, headSha, allRoots(components));
    const headPaths = diffs.map((d) => d.newPath).filter((p): p is string => !!p);
    const priorPaths = diffs.map((d) => d.oldPath).filter((p): p is string => !!p);
    // A file can change component scope without changing content; scanning both sides of every
    // touched path keeps the function-level comparison exact.
    headFiles = await inventoryAtCommit(repo, headSha, { scope, cache, paths: [...headPaths, ...priorPaths] });
    priorFiles = await inventoryAtCommit(repo, priorSha, { scope, cache, paths: [...priorPaths, ...headPaths] });
  }

  const head = index(headFiles);
  const prior = index(priorFiles);

  const result: ChangedFunction[] = [];
  const newOnes: Located[] = [];
  for (const [id, h] of head) {
    const p = prior.get(id);
    if (firstRelease || !p) newOnes.push(h);
    else if (p.unit.bodyHash !== h.unit.bodyHash) result.push(changed(h, 'MODIFIED', p, null));
  }
  const deletedMap = new Map<string, Located>();
  if (!firstRelease) for (const [id, p] of prior) if (!head.has(id)) deletedMap.set(id, p);

  // MOVED: same body, different identity (file move or rename with identical body).
  const deletedByBody = new Map<string, Located[]>();
  for (const d of deletedMap.values()) {
    const list = deletedByBody.get(d.unit.bodyHash) ?? [];
    list.push(d);
    deletedByBody.set(d.unit.bodyHash, list);
  }
  const stillNew: Located[] = [];
  for (const n of newOnes) {
    const candidates = firstRelease ? undefined : deletedByBody.get(n.unit.bodyHash);
    const match = candidates?.shift();
    if (match) {
      deletedMap.delete(match.unit.functionId);
      result.push(changed(n, 'MOVED', match, match.unit.functionId));
    } else stillNew.push(n);
  }

  // SIGNATURE_CHANGED: same path and qualified name, exactly one deleted and one new.
  const key = (l: Located) => `${l.file.path}\n${l.unit.name}`;
  const newByKey = new Map<string, Located[]>();
  for (const n of stillNew) newByKey.set(key(n), [...(newByKey.get(key(n)) ?? []), n]);
  const delByKey = new Map<string, Located[]>();
  for (const d of deletedMap.values()) delByKey.set(key(d), [...(delByKey.get(key(d)) ?? []), d]);
  for (const n of stillNew) {
    const ns = newByKey.get(key(n))!;
    const ds = delByKey.get(key(n));
    if (!firstRelease && ns.length === 1 && ds?.length === 1) {
      deletedMap.delete(ds[0].unit.functionId);
      result.push(changed(n, 'SIGNATURE_CHANGED', ds[0], ds[0].unit.functionId));
    } else result.push(changed(n, 'NEW', null, null));
  }

  const cmp = (a: ChangedFunction, b: ChangedFunction) =>
    a.componentName.localeCompare(b.componentName) ||
    (a.packageName ?? '').localeCompare(b.packageName ?? '') ||
    a.path.localeCompare(b.path) ||
    a.startLine - b.startLine;

  return {
    scannerVersion: SCANNER_VERSION,
    headSha,
    priorSha,
    firstRelease,
    changed: result.sort(cmp),
    deleted: [...deletedMap.values()]
      .map(({ unit, file }) => ({
        functionId: unit.functionId,
        componentName: file.componentName,
        path: file.path,
        signature: unit.signature,
        name: unit.name,
        kind: unit.kind,
      }))
      .sort((a, b) => a.path.localeCompare(b.path) || a.signature.localeCompare(b.signature)),
    stats: { headFiles: headFiles.size, priorFiles: priorFiles.size },
  };
}
