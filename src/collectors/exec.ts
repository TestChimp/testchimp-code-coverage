import { execFile } from 'node:child_process';

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;

/** Run a command without a shell. Rejects with the command's stderr on a non-zero exit. */
export const defaultExec: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd: opts.cwd, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException;
          const hint = e.code === 'ENOENT' ? ` (is "${cmd}" installed and on PATH?)` : '';
          reject(new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed: ${(stderr || e.message).trim().split('\n').slice(-3).join(' | ')}${hint}`));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
