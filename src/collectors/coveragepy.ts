import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveContainer } from './docker.js';
import { defaultExec, type Exec } from './exec.js';

export interface CoveragePyReportOptions {
  python?: string;
  exec?: Exec;
  cwd?: string;
  /** Repo root on the host: used with `pathMap` to build a temporary `.coveragerc` `[paths]` section. */
  repoRoot?: string;
  /** Container/build prefix -> repo-relative prefix, e.g. `{ "/app": "services/ml/app" }`. */
  pathMap?: Record<string, string>;
  /** Optional container selector (`"<name>"` or `"compose:<svc>"`) to run `coverage combine` + `coverage json` inside the container. */
  container?: string;
  /** Path to the coverage data directory inside the container (e.g. `"/cov"`). Required when `container` is used without host `python`. */
  containerDataDir?: string;
  /** Report format produced by `coverage` (`json` default, or `xml` Cobertura). */
  format?: 'json' | 'xml';
}

/**
 * Build `.coveragerc` contents with `[paths]` rules so `coverage combine` rewrites container paths (such as
 * `/app/views.py`) onto the host checkout paths (`<repoRoot>/services/ml/app/views.py`) before `coverage json`
 * inspects source files.
 */
export function buildCoveragePyRcfile(repoRoot: string, pathMap: Record<string, string>): string | null {
  const entries = Object.entries(pathMap).filter(([from]) => from.trim().length > 0);
  if (!entries.length) return null;
  const lines = ['[run]', 'relative_files = false', '', '[paths]'];
  entries.forEach(([from, to], idx) => {
    const hostPath = to ? resolve(repoRoot, to) : resolve(repoRoot);
    lines.push(`source_${idx} =`, `    ${hostPath}`, `    ${from}`);
  });
  return lines.join('\n') + '\n';
}

/**
 * coverage.py runs inside the Python server (`coverage run --parallel-mode ... -m server`, started fresh per
 * batch) and writes `.coverage.*` files when it stops. This combines them and returns the JSON (or XML) report.
 *
 * Supports both host-side execution (generating a temporary `.coveragerc` `[paths]` mapping when `pathMap` is
 * configured so container paths remap onto the host checkout) and in-container execution via `docker exec`.
 */
export async function coveragePyReport(
  dataDir: string,
  reportOut: string,
  opts: CoveragePyReportOptions = {},
): Promise<string> {
  const exec = opts.exec ?? defaultExec;
  const python = opts.python ?? 'python3';
  const format = opts.format ?? 'json';

  if (opts.container && opts.containerDataDir) {
    const id = await resolveContainer(opts.container, { cwd: opts.cwd, exec });
    const cDir = opts.containerDataDir.replace(/\/+$/, '');
    const cData = `${cDir}/.coverage`;
    const cOut = `${cDir}/tc-coverage-report.${format}`;
    // Combine any parallel `.coverage.*` shards inside the container if present, then emit the report.
    await exec(
      'docker',
      [
        'exec',
        id,
        'sh',
        '-c',
        `set -e; ls "${cDir}"/.coverage.* >/dev/null 2>&1 && ${python} -m coverage combine --keep --data-file="${cData}" "${cDir}"/.coverage.* || true; ${python} -m coverage ${format} --data-file="${cData}" -o "${cOut}"`,
      ],
      { cwd: opts.cwd, timeoutMs: 120_000 },
    );
    mkdirSync(dirname(reportOut), { recursive: true });
    const hostFromBind = join(dataDir, `tc-coverage-report.${format}`);
    if (existsSync(hostFromBind)) {
      const content = readFileSync(hostFromBind, 'utf8');
      if (hostFromBind !== reportOut) writeFileSync(reportOut, content, 'utf8');
      return content;
    }
    await exec('docker', ['cp', `${id}:${cOut}`, reportOut], { cwd: opts.cwd, timeoutMs: 30_000 });
    return readFileSync(reportOut, 'utf8');
  }

  const dataFile = join(dataDir, '.coverage');
  const parts = existsSync(dataDir) ? readdirSync(dataDir).filter((f) => f.startsWith('.coverage.')) : [];
  if (!parts.length && !existsSync(dataFile)) {
    throw new Error(
      `no coverage data in ${dataDir}. The Python server must exit (SIGTERM is fine, with [run] sigterm = true) before collecting.`,
    );
  }

  mkdirSync(dirname(reportOut), { recursive: true });
  let rcArgs: string[] = [];
  if (opts.repoRoot && opts.pathMap && Object.keys(opts.pathMap).length > 0) {
    const rcContent = buildCoveragePyRcfile(opts.repoRoot, opts.pathMap);
    if (rcContent) {
      const rcPath = join(dirname(reportOut), 'coveragerc');
      writeFileSync(rcPath, rcContent, 'utf8');
      rcArgs = [`--rcfile=${rcPath}`];
    }
  }

  // Copy/combine into a scratch data file inside dirname(reportOut) when pathMap is active so --keep leaves originals untouched
  // while combine rewrites paths into the combined file.
  const workDataFile = rcArgs.length ? join(dirname(reportOut), '.coverage.combined') : dataFile;
  if (parts.length) {
    await exec(python, [
      '-m',
      'coverage',
      'combine',
      '--keep',
      ...rcArgs,
      `--data-file=${workDataFile}`,
      ...parts.map((p) => join(dataDir, p)),
    ]);
  } else if (rcArgs.length && existsSync(dataFile)) {
    // `coverage combine` also remaps a single `.coverage` file when passed explicitly.
    await exec(python, ['-m', 'coverage', 'combine', '--keep', ...rcArgs, `--data-file=${workDataFile}`, dataFile]);
  }
  await exec(python, ['-m', 'coverage', format, ...rcArgs, `--data-file=${workDataFile}`, '-o', reportOut]);
  return readFileSync(reportOut, 'utf8');
}
