import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultExec, type Exec } from './exec.js';

/**
 * coverage.py runs inside the Python server (`coverage run --parallel-mode ... -m server`, started fresh per
 * batch) and writes `.coverage.*` files when it stops. This combines them and returns the JSON report.
 */
export async function coveragePyReport(
  dataDir: string,
  jsonOut: string,
  opts: { python?: string; exec?: Exec } = {},
): Promise<string> {
  const exec = opts.exec ?? defaultExec;
  const python = opts.python ?? 'python3';
  const dataFile = join(dataDir, '.coverage');
  const parts = existsSync(dataDir) ? readdirSync(dataDir).filter((f) => f.startsWith('.coverage.')) : [];
  if (!parts.length && !existsSync(dataFile)) {
    throw new Error(
      `no coverage data in ${dataDir}. The Python server must exit (SIGTERM is fine, with [run] sigterm = true) before collecting.`,
    );
  }
  if (parts.length) {
    await exec(python, ['-m', 'coverage', 'combine', '--keep', `--data-file=${dataFile}`, ...parts.map((p) => join(dataDir, p))]);
  }
  await exec(python, ['-m', 'coverage', 'json', `--data-file=${dataFile}`, '-o', jsonOut]);
  return readFileSync(jsonOut, 'utf8');
}
