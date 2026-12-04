import { readFileSync } from 'node:fs';
import { defaultExec, type Exec } from './exec.js';

/**
 * `dotnet-coverage` in server mode (`dotnet-coverage collect --server-mode --session-id <id> -- <app>`).
 * EXPERIMENTAL: the command lines follow Microsoft's documentation and are covered by tests that fake the
 * tool; they have not been run against a live ASP.NET app yet (plan spike S5).
 */
export async function dotnetSnapshot(
  sessionId: string,
  outFile: string,
  opts: { reset: boolean; exec?: Exec; format?: 'cobertura' | 'xml' | 'coverage' },
): Promise<void> {
  const args = ['snapshot', '--output', outFile, '--output-format', opts.format ?? 'cobertura'];
  if (opts.reset) args.push('--reset');
  args.push(sessionId);
  try {
    await (opts.exec ?? defaultExec)('dotnet-coverage', args, { timeoutMs: 120_000 });
  } catch (e) {
    throw new Error(`${(e as Error).message}. Install it with: dotnet tool install -g dotnet-coverage`);
  }
}

export function readCobertura(outFile: string): string {
  return readFileSync(outFile, 'utf8');
}
