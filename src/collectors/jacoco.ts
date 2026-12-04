import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { defaultExec, type Exec } from './exec.js';

/** Pinned: the CLI downloaded to `~/.testchimp/tools` is checked against this digest before it is run. */
export const JACOCO_VERSION = '0.8.12';
export const JACOCO_CLI_SHA256 = '594c01125b84864a7fc5a9efab19b71b7de36b27346863f6d7cd0cd45400ceb0';

export function toolsDir(): string {
  return join(process.env.TESTCHIMP_TOOLS_DIR || join(homedir(), '.testchimp', 'tools'));
}

export function jacocoCliUrl(version = JACOCO_VERSION): string {
  return `https://repo1.maven.org/maven2/org/jacoco/org.jacoco.cli/${version}/org.jacoco.cli-${version}-nodeps.jar`;
}

export function jacocoAgentUrl(version = JACOCO_VERSION): string {
  return `https://repo1.maven.org/maven2/org/jacoco/org.jacoco.agent/${version}/org.jacoco.agent-${version}-runtime.jar`;
}

export function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Download `url` to `dest` unless a file with the expected digest is already there. */
export async function ensureTool(
  url: string,
  dest: string,
  expectedSha256: string,
  fetchBytes: (url: string) => Promise<Buffer> = async (u) => {
    const r = await fetch(u, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`download of ${u} failed: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  },
): Promise<string> {
  if (existsSync(dest) && sha256(readFileSync(dest)) === expectedSha256) return dest;
  const bytes = await fetchBytes(url);
  const got = sha256(bytes);
  if (got !== expectedSha256) {
    throw new Error(`Downloaded ${url} has digest ${got}, expected ${expectedSha256}. Refusing to run it.`);
  }
  mkdirSync(join(dest, '..'), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, dest);
  return dest;
}

export function ensureJacocoCli(fetchBytes?: (url: string) => Promise<Buffer>): Promise<string> {
  return ensureTool(jacocoCliUrl(), join(toolsDir(), `jacococli-${JACOCO_VERSION}.jar`), JACOCO_CLI_SHA256, fetchBytes);
}

export class StaleClassesError extends Error {}

/** Re-check the cached jar immediately before running it (the tools dir may be shared). */
export function verifiedJar(jar: string): string {
  if (sha256(readFileSync(jar)) !== JACOCO_CLI_SHA256) throw new Error(`${jar} no longer matches the pinned digest; refusing to run it.`);
  return jar;
}

export function splitEndpoint(endpoint: string): { address: string; port: string } {
  const m = /^([^:]+):(\d+)$/.exec(endpoint.trim());
  if (!m) throw new Error(`bad JaCoCo endpoint "${endpoint}" (expected host:port)`);
  return { address: m[1], port: m[2] };
}

/** Dump the agent's execution data over TCP. `reset` zeroes the counters, which is how a batch starts clean. */
export async function jacocoDump(
  jar: string,
  endpoint: string,
  destFile: string,
  opts: { reset: boolean; exec?: Exec },
): Promise<void> {
  const { address, port } = splitEndpoint(endpoint);
  const args = ['-jar', jar, 'dump', '--address', address, '--port', port, '--destfile', destFile];
  if (opts.reset) args.push('--reset');
  try {
    await (opts.exec ?? defaultExec)('java', args, { timeoutMs: 60_000 });
  } catch (e) {
    throw new Error(
      `${(e as Error).message}. Is the app running with -javaagent:jacocoagent.jar=output=tcpserver,address=127.0.0.1,port=${port}?`,
    );
  }
}

export async function jacocoReportXml(
  jar: string,
  execFile: string,
  classesDirs: string[],
  sourceRoots: string[],
  xmlOut: string,
  exec: Exec = defaultExec,
): Promise<string> {
  const args = ['-jar', jar, 'report', execFile];
  for (const d of classesDirs) args.push('--classfiles', d);
  for (const s of sourceRoots) args.push('--sourcefiles', s);
  args.push('--xml', xmlOut);
  const res = await exec('java', args, { timeoutMs: 120_000 });
  // JaCoCo exits 0 but matches nothing when the classes are not the ones that ran.
  if (/do not match with execution data|Classes in bundle .* do not match/i.test(res.stderr + res.stdout)) {
    throw new StaleClassesError('JaCoCo classes do not match the running application (stale classesDir or image)');
  }
  return readFileSync(xmlOut, 'utf8');
}
