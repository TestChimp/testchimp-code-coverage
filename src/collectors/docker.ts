import { defaultExec, type Exec } from './exec.js';

export interface ResolveContainerOptions {
  cwd?: string;
  exec?: Exec;
}

/**
 * Resolve a container selector (`"<container-name-or-id>"` or `"compose:<service>"` / `"compose:<composeFile>:<service>"`)
 * to a running Docker container ID or name.
 */
export async function resolveContainer(selector: string, opts: ResolveContainerOptions = {}): Promise<string> {
  const exec = opts.exec ?? defaultExec;
  const trimmed = selector.trim();
  if (!trimmed) throw new Error('empty container selector');
  if (!trimmed.startsWith('compose:')) {
    return trimmed;
  }
  const rest = trimmed.slice('compose:'.length);
  const colon = rest.lastIndexOf(':');
  const composeFile = colon > 0 ? rest.slice(0, colon) : undefined;
  const service = colon > 0 ? rest.slice(colon + 1) : rest;
  if (!service) throw new Error(`bad compose container selector "${selector}" (expected "compose:<service>" or "compose:<file>:<service>")`);
  const args = ['compose'];
  if (composeFile) args.push('-f', composeFile);
  args.push('ps', '-q', service);
  const { stdout } = await exec('docker', args, { cwd: opts.cwd, timeoutMs: 15_000 });
  const id = stdout.trim().split(/\r?\n/)[0]?.trim();
  if (!id) {
    throw new Error(`no running container for "${selector}" (is docker compose up?)`);
  }
  return id;
}

/** Check whether a container selector points to a currently running container. */
export async function isContainerRunning(selector: string, opts: ResolveContainerOptions = {}): Promise<{ running: boolean; id?: string; error?: string }> {
  const exec = opts.exec ?? defaultExec;
  try {
    const id = await resolveContainer(selector, opts);
    const { stdout } = await exec('docker', ['inspect', '-f', '{{.State.Running}}', id], { cwd: opts.cwd, timeoutMs: 10_000 });
    const running = stdout.trim() === 'true';
    return running ? { running: true, id } : { running: false, id, error: `container "${selector}" is not running` };
  } catch (e) {
    return { running: false, error: (e as Error).message };
  }
}
