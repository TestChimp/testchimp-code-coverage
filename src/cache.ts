import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Language, RawFileInventory } from './types.js';
import { SCANNER_VERSION } from './version.js';

/**
 * Content-addressed cache of scan results, keyed by (blob SHA, language, scanner version).
 * Results are path-independent, so one entry serves every commit and path that holds the blob.
 */
export interface InventoryCache {
  get(blobSha: string, language: Language): RawFileInventory | undefined;
  set(blobSha: string, language: Language, inv: RawFileInventory): void;
}

export class MemoryInventoryCache implements InventoryCache {
  private map = new Map<string, RawFileInventory>();
  get(blobSha: string, language: Language) {
    return this.map.get(`${language}:${blobSha}`);
  }
  set(blobSha: string, language: Language, inv: RawFileInventory) {
    this.map.set(`${language}:${blobSha}`, inv);
  }
}

export function defaultCacheDir(): string {
  return process.env.TESTCHIMP_CODE_COVERAGE_CACHE ?? join(homedir(), '.testchimp', 'cache', 'code-inventory');
}

export class FileInventoryCache implements InventoryCache {
  private memory = new MemoryInventoryCache();
  constructor(readonly dir: string = defaultCacheDir()) {}

  private file(blobSha: string, language: Language) {
    return join(this.dir, `v${SCANNER_VERSION}`, language, blobSha.slice(0, 2), `${blobSha}.json`);
  }

  get(blobSha: string, language: Language) {
    const hit = this.memory.get(blobSha, language);
    if (hit) return hit;
    try {
      const inv = JSON.parse(readFileSync(this.file(blobSha, language), 'utf8')) as RawFileInventory;
      this.memory.set(blobSha, language, inv);
      return inv;
    } catch {
      return undefined;
    }
  }

  set(blobSha: string, language: Language, inv: RawFileInventory) {
    this.memory.set(blobSha, language, inv);
    try {
      const f = this.file(blobSha, language);
      mkdirSync(dirname(f), { recursive: true });
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(inv));
      renameSync(tmp, f);
    } catch {
      // the cache is best-effort
    }
  }
}
