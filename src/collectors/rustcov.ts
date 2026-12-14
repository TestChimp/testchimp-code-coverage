import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultExec, type Exec } from './exec.js';

/** Allowed snapshot file names from the Rust helper. */
export const RUST_SNAPSHOT_NAMES = /^[A-Za-z0-9._-]+\.profraw$/;

const RUSTUP_HINT = 'llvm tools not found: rustup component add llvm-tools-preview (they must come from the toolchain that built the binary)';

export interface LlvmTools {
  profdata: string;
  cov: string;
}

/**
 * Locate llvm-profdata and llvm-cov. LLVM_PROFDATA and LLVM_COV win when both are set; otherwise the tools
 * come from the rustc sysroot (the same toolchain that built the binary). Run with `cwd` set to the project
 * directory so that rust-toolchain.toml is honoured.
 */
export async function findLlvmTools(opts: { exec?: Exec; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<LlvmTools> {
  const env = opts.env ?? process.env;
  const exec = opts.exec ?? defaultExec;
  const profdata = env.LLVM_PROFDATA;
  const cov = env.LLVM_COV;
  if (!profdata !== !cov) throw new Error('set both LLVM_PROFDATA and LLVM_COV');
  if (profdata && cov) return { profdata, cov };
  try {
    const sysroot = (await exec('rustc', ['--print', 'sysroot'], { cwd: opts.cwd })).stdout.trim();
    const host = /^host:\s*(\S+)/m.exec((await exec('rustc', ['-vV'], { cwd: opts.cwd })).stdout)?.[1];
    if (sysroot && host) {
      const dir = join(sysroot, 'lib', 'rustlib', host, 'bin');
      const found = { profdata: join(dir, 'llvm-profdata'), cov: join(dir, 'llvm-cov') };
      if (existsSync(found.profdata) && existsSync(found.cov)) return found;
    }
  } catch {
    // rustc missing or failing: fall through to the install hint
  }
  throw new Error(RUSTUP_HINT);
}

export type RustProfileMismatchCause = 'binary-mismatch' | 'version-mismatch' | 'not-instrumented' | 'no-profile' | 'other';

const CAUSE_MESSAGES: Record<RustProfileMismatchCause, string> = {
  'binary-mismatch': 'the profile was not produced by this binary (it was rebuilt, or it is a different binary)',
  'version-mismatch': 'the llvm tools come from a different toolchain than the one that built the binary',
  'not-instrumented': 'the binary was not built with -C instrument-coverage',
  'no-profile': 'no profile could be merged: the profile dir was empty or the server was not shut down gracefully',
  other: 'llvm could not read the profile',
};

/** Classify llvm-profdata and llvm-cov error text. The version mismatch text also says "no profile can be merged", so it is checked first. */
export function classifyLlvmError(text: string): RustProfileMismatchCause {
  if (/Missing binary ID/i.test(text)) return 'binary-mismatch';
  if (/raw profile version mismatch/i.test(text)) return 'version-mismatch';
  if (/no coverage data found/i.test(text)) return 'not-instrumented';
  if (/no profile can be merged/i.test(text)) return 'no-profile';
  return 'other';
}

/** A Rust profile that cannot be turned into a report. Never treat this as zero coverage. */
export class RustProfileMismatchError extends Error {
  readonly cause: RustProfileMismatchCause;
  readonly llvmText: string;
  constructor(llvmText: string, cause: RustProfileMismatchCause = classifyLlvmError(llvmText)) {
    super(`Rust coverage profile unusable: ${CAUSE_MESSAGES[cause]}. llvm said: ${llvmText}`);
    this.name = 'RustProfileMismatchError';
    this.cause = cause;
    this.llvmText = llvmText;
  }
}

/** Merge raw profiles and export LCOV for the binary. --check-binary-ids is mandatory: without it a profile from another binary exits 0 with all-zero counts. */
export async function rustProfrawToLcov(
  profraws: string[],
  binary: string,
  workDir: string,
  opts: { exec?: Exec; tools?: LlvmTools } = {},
): Promise<string> {
  if (profraws.length === 0) throw new RustProfileMismatchError('no profile can be merged: no .profraw files were given', 'no-profile');
  const exec = opts.exec ?? defaultExec;
  const tools = opts.tools ?? (await findLlvmTools({ exec }));
  // llvm-profdata does not create missing parent directories of -o.
  await mkdir(workDir, { recursive: true });
  const merged = join(workDir, 'merged.profdata');
  const wrap = (e: unknown): never => {
    throw new RustProfileMismatchError(e instanceof Error ? e.message : String(e));
  };
  await exec(tools.profdata, ['merge', '-sparse', ...profraws, '-o', merged], { timeoutMs: 120_000 }).catch(wrap);
  const res = await exec(
    tools.cov,
    ['export', '--check-binary-ids', '-format=lcov', `-instr-profile=${merged}`, '-ignore-filename-regex=(\\.cargo/registry|/rustc/)', binary],
    { timeoutMs: 120_000 },
  ).catch(wrap);
  return res.stdout;
}
