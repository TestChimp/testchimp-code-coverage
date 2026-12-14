export type Language = 'typescript' | 'tsx' | 'javascript' | 'java' | 'python' | 'csharp' | 'go' | 'rust' | 'kotlin' | 'angular-template';

export type UnitKind =
  | 'function'
  | 'method'
  | 'constructor'
  | 'accessor'
  | 'callback'
  | 'module'
  | 'class-init'
  | 'template';

/** A unit as produced by the scanner, before it is tied to a path. Cacheable by blob SHA. */
export interface RawUnit {
  /** Normalized signature, unique within the file (collisions get `#2`, `#3`). */
  signature: string;
  /** Qualified name without parameters, e.g. `OrderService.refund`. */
  name: string;
  kind: UnitKind;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  /** Lines (relative to startLine) that hold code owned by this unit. */
  codeRelLines: number[];
  /**
   * Line (relative to startLine) where the function body begins; lines before it are declaration
   * (decorators, `def`, signature). 0 when the body opens on the signature line (`{`).
   */
  bodyStartRel: number;
  bodyHash: string;
  /** Package or namespace when the language defines it in source (Java, C#). */
  packageName: string | null;
}

export interface Unit extends RawUnit {
  /** hex(sha256(path + "\n" + signature))[0:32] */
  functionId: string;
}

export interface RawFileInventory {
  language: Language;
  /** Next.js `'use client'` / `'use server'` directive, if any. */
  directive: string | null;
  /** True when the file declares `export const runtime = 'edge'`. */
  edgeRuntime: boolean;
  units: RawUnit[];
}

export interface FileInventory extends Omit<RawFileInventory, 'units'> {
  path: string;
  units: Unit[];
}
