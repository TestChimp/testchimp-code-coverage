import { readFile } from 'node:fs/promises';
import { defaultExec, type Exec } from './exec.js';

/** Allowed snapshot file names from the Go helper: `covmeta.<hash>` and `covcounters.<hash>.<pid>.<unixnano>`. */
export const GO_SNAPSHOT_NAMES = /^cov(meta|counters)\.[A-Za-z0-9._-]+$/;

/** Convert a Go coverage data dir to the text profile format and return its text. */
export async function goCovdataTextfmt(
  inputDir: string,
  outFile: string,
  opts: { go?: string; exec?: Exec } = {},
): Promise<string> {
  const exec = opts.exec ?? defaultExec;
  await exec(opts.go ?? 'go', ['tool', 'covdata', 'textfmt', `-i=${inputDir}`, `-o=${outFile}`], { timeoutMs: 120_000 });
  return readFile(outFile, 'utf8');
}
