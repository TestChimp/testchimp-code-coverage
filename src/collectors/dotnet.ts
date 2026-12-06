import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveContainer } from './docker.js';
import { defaultExec, type Exec } from './exec.js';

export interface DotnetSnapshotOptions {
  reset: boolean;
  exec?: Exec;
  cwd?: string;
  format?: 'cobertura' | 'xml' | 'coverage';
  /** Optional container selector (`"<name>"` or `"compose:<service>"`) when the .NET app runs inside Docker. */
  container?: string;
}

/**
 * `dotnet-coverage` in server mode (`dotnet-coverage collect --server-mode --session-id <id> -- <app>`).
 * Supports both host processes and containerized processes (via `docker exec` + `docker cp`, since
 * `dotnet-coverage` sessions use local IPC inside the container's namespace).
 */
export async function dotnetSnapshot(
  sessionId: string,
  outFile: string,
  opts: DotnetSnapshotOptions,
): Promise<void> {
  const exec = opts.exec ?? defaultExec;
  const fmt = opts.format ?? 'cobertura';
  mkdirSync(dirname(outFile), { recursive: true });

  if (opts.container) {
    const id = await resolveContainer(opts.container, { cwd: opts.cwd, exec });
    const containerOut = `/tmp/tc-dotnet-${process.pid}-${Date.now()}.${fmt}.xml`;
    const args = ['exec', id, 'dotnet-coverage', 'snapshot', '--output', containerOut, '--output-format', fmt];
    if (opts.reset) args.push('--reset');
    args.push(sessionId);
    try {
      await exec('docker', args, { cwd: opts.cwd, timeoutMs: 120_000 });
      await exec('docker', ['cp', `${id}:${containerOut}`, outFile], { cwd: opts.cwd, timeoutMs: 30_000 });
      await exec('docker', ['exec', id, 'rm', '-f', containerOut], { cwd: opts.cwd, timeoutMs: 10_000 }).catch(() => undefined);
    } catch (e) {
      throw new Error(
        `${(e as Error).message}. Ensure dotnet-coverage is installed inside container "${opts.container}" and running with --server-mode --session-id ${sessionId}`,
      );
    }
    return;
  }

  const args = ['snapshot', '--output', outFile, '--output-format', fmt];
  if (opts.reset) args.push('--reset');
  args.push(sessionId);
  try {
    await exec('dotnet-coverage', args, { cwd: opts.cwd, timeoutMs: 120_000 });
  } catch (e) {
    throw new Error(`${(e as Error).message}. Install it with: dotnet tool install -g dotnet-coverage`);
  }
}

export function readCobertura(outFile: string): string {
  if (!existsSync(outFile)) {
    throw new Error(
      `no Cobertura report at ${outFile}. Ensure the .NET container/process exited cleanly so dotnet-coverage flushed its report.`,
    );
  }
  return readFileSync(outFile, 'utf8');
}
