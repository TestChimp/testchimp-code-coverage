import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const MAX_BUFFER = 1024 * 1024 * 1024;

export interface TreeEntry {
  path: string;
  blobSha: string;
}

export type DiffStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T';

export interface DiffEntry {
  status: DiffStatus;
  /** Path at the prior commit (absent for A). */
  oldPath: string | null;
  /** Path at the head commit (absent for D). */
  newPath: string | null;
}

/**
 * Read-only access to a git repository through the `git` binary. Code is always read from git
 * objects at a commit, never from the working tree.
 */
export class GitRepo {
  private treeCache = new Map<string, Promise<Map<string, string>>>();

  constructor(readonly root: string) {}

  static async open(cwd: string = process.cwd()): Promise<GitRepo> {
    const { stdout } = await execFileP('git', ['rev-parse', '--show-toplevel'], { cwd });
    return new GitRepo(stdout.trim());
  }

  async git(args: string[]): Promise<string> {
    // Never wait on a credential prompt; fetches get a deadline so a dead network cannot stall a test run.
    const timeout = args[0] === 'fetch' ? 60_000 : undefined;
    const { stdout } = await execFileP('git', args, {
      cwd: this.root,
      maxBuffer: MAX_BUFFER,
      timeout,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout;
  }

  /** Full commit SHA for a ref, or null when it does not resolve. */
  async resolveCommit(ref: string): Promise<string | null> {
    try {
      return (await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || null;
    } catch {
      return null;
    }
  }

  async hasCommit(sha: string): Promise<boolean> {
    try {
      await this.git(['cat-file', '-e', `${sha}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  /** Make sure a commit is present locally, fetching it from `remote` when missing. */
  async ensureCommit(sha: string, remote = 'origin'): Promise<boolean> {
    if (await this.hasCommit(sha)) return true;
    const shallow = (await this.git(['rev-parse', '--is-shallow-repository']).catch(() => 'false')).trim() === 'true';
    const attempts: string[][] = [
      ['fetch', '--no-tags', ...(shallow ? ['--depth=1'] : []), remote, sha],
      ['fetch', '--no-tags', remote, '+refs/pull/*/head:refs/remotes/origin/pr/*'],
    ];
    for (const args of attempts) {
      try {
        await this.git(args);
      } catch {
        // try next strategy
      }
      if (await this.hasCommit(sha)) return true;
    }
    return false;
  }

  /** path -> blob SHA for every regular file at a commit (symlinks and submodules skipped). */
  lsTree(sha: string): Promise<Map<string, string>> {
    let p = this.treeCache.get(sha);
    if (!p) {
      p = (async () => {
        const out = await this.git(['ls-tree', '-r', '-z', '--full-tree', sha]);
        const map = new Map<string, string>();
        for (const rec of out.split('\0')) {
          if (!rec) continue;
          const tab = rec.indexOf('\t');
          const [mode, type, blob] = rec.slice(0, tab).split(' ');
          if (type !== 'blob' || mode === '120000') continue;
          map.set(rec.slice(tab + 1), blob);
        }
        return map;
      })();
      this.treeCache.set(sha, p);
    }
    return p;
  }

  /** Name-status diff between two commits, with rename detection, limited to `pathspecs`. */
  async diff(fromSha: string, toSha: string, pathspecs: string[] = []): Promise<DiffEntry[]> {
    const args = ['diff', '--name-status', '-z', '-M', '--no-color', fromSha, toSha];
    const specs = pathspecs.filter((p) => p && p !== '.');
    if (specs.length) args.push('--', ...specs);
    const parts = (await this.git(args)).split('\0');
    const out: DiffEntry[] = [];
    for (let i = 0; i < parts.length; ) {
      const code = parts[i++];
      if (!code) continue;
      const status = code[0] as DiffStatus;
      if (status === 'R' || status === 'C') {
        const oldPath = parts[i++];
        const newPath = parts[i++];
        out.push({ status, oldPath: status === 'C' ? null : oldPath, newPath });
      } else {
        const path = parts[i++];
        out.push({ status, oldPath: status === 'A' ? null : path, newPath: status === 'D' ? null : path });
      }
    }
    return out;
  }

  /** True when the working tree has uncommitted changes under `pathspecs`. */
  async isDirty(pathspecs: string[] = []): Promise<boolean> {
    const args = ['status', '--porcelain', '-z'];
    const specs = pathspecs.filter((p) => p && p !== '.');
    if (specs.length) args.push('--', ...specs);
    return (await this.git(args)).length > 0;
  }

  /** Read many blobs in one `git cat-file --batch` process. */
  readBlobs(shas: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(shas)];
    if (!unique.length) return Promise.resolve(new Map());
    return new Promise((resolve, reject) => {
      const proc = spawn('git', ['cat-file', '--batch'], { cwd: this.root });
      const chunks: Buffer[] = [];
      proc.stdout.on('data', (c: Buffer) => chunks.push(c));
      proc.stderr.on('data', () => {});
      proc.on('error', reject);
      proc.on('close', (code) => {
        if (code !== 0) return reject(new Error(`git cat-file exited with ${code}`));
        const buf = Buffer.concat(chunks);
        const result = new Map<string, string>();
        let pos = 0;
        for (const sha of unique) {
          const nl = buf.indexOf(0x0a, pos);
          if (nl < 0) break;
          const header = buf.subarray(pos, nl).toString('utf8');
          pos = nl + 1;
          if (header.endsWith(' missing')) continue;
          const size = Number(header.split(' ')[2]);
          result.set(sha, buf.subarray(pos, pos + size).toString('utf8'));
          pos += size + 1;
        }
        resolve(result);
      });
      proc.stdin.end(`${unique.join('\n')}\n`);
    });
  }
}
