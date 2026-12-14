import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import picomatch from 'picomatch';
import { resolveContainer } from './docker.js';
import { defaultExec, type Exec } from './exec.js';

/**
 * Pinned: the report CLI downloaded to `~/.testchimp/tools` is checked against this digest before it is run.
 * 0.8.14 credits executed Kotlin `inline` functions and reads class files above major 67 (Java 24 and later).
 */
export const JACOCO_VERSION = '0.8.14';
export const JACOCO_CLI_SHA256 = '811c7f8c6b358c5d68a8973cfa867f6892be7a671b697a4b13c4b447e6daf75c';
/** The agent version we document and test with: the same as the report CLI. The agent jar is never downloaded or verified here (only the report CLI is). */
export const JACOCO_AGENT_VERSION = '0.8.14';

export function toolsDir(): string {
  return join(process.env.TESTCHIMP_TOOLS_DIR || join(homedir(), '.testchimp', 'tools'));
}

export function jacocoCliUrl(version = JACOCO_VERSION): string {
  return `https://repo1.maven.org/maven2/org/jacoco/org.jacoco.cli/${version}/org.jacoco.cli-${version}-nodeps.jar`;
}

export function jacocoAgentUrl(version = JACOCO_AGENT_VERSION): string {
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

export interface ExtractContainerClassesOptions {
  /** Glob patterns of nested JAR basenames in `BOOT-INF/lib/` or `WEB-INF/lib/` to include (e.g. `["feature-ingest-*.jar"]`). */
  includeJars?: string[];
  cwd?: string;
  exec?: Exec;
}

/**
 * Copy Java bytecode (`containerClassesPath`, e.g. `/app/app.jar` or `/app/classes`) out of a running container
 * into `destDir`, and return the list of `--classfiles` paths to pass to `jacocoReportXml`.
 *
 * When `containerClassesPath` is a Spring Boot / WAR fat archive containing `BOOT-INF/classes/` or `WEB-INF/classes/`,
 * only the application's own classes (plus any nested JARs matching `includeJars`) are extracted so JaCoCo never
 * scans hundreds of third-party dependency JARs.
 */
export async function extractContainerClasses(
  containerSelector: string,
  containerClassesPath: string,
  destDir: string,
  opts: ExtractContainerClassesOptions = {},
): Promise<string[]> {
  const exec = opts.exec ?? defaultExec;
  const id = await resolveContainer(containerSelector, { cwd: opts.cwd, exec });
  const copyDir = join(destDir, 'copied');
  mkdirSync(copyDir, { recursive: true });
  await exec('docker', ['cp', `${id}:${containerClassesPath}`, copyDir], { cwd: opts.cwd, timeoutMs: 60_000 });
  const copiedName = basename(containerClassesPath.replace(/\/+$/, '')) || 'classes';
  const copiedPath = join(copyDir, copiedName);
  const target = existsSync(copiedPath) ? copiedPath : firstChild(copyDir);
  if (!target) {
    throw new Error(`docker cp ${id}:${containerClassesPath} produced no files`);
  }
  const st = statSync(target);
  if (st.isDirectory()) {
    return [target];
  }
  if (/\.(jar|war)$/i.test(target)) {
    return unpackFatArchiveClasses(target, join(destDir, 'unpacked'), opts.includeJars);
  }
  return [target];
}

function firstChild(dir: string): string | undefined {
  const entries = readdirSync(dir);
  return entries.length ? join(dir, entries[0]) : undefined;
}

/**
 * Inspect a JAR/WAR buffer using the ZIP Central Directory. If it has `BOOT-INF/classes/` or `WEB-INF/classes/`,
 * extract those `.class` files (stripping the prefix so package layout starts at root) plus any nested JARs under
 * `BOOT-INF/lib/` or `WEB-INF/lib/` matching `includeJars`. For a plain JAR, return `[jarPath]` directly.
 */
export function unpackFatArchiveClasses(jarPath: string, outDir: string, includeJars?: string[]): string[] {
  const buf = readFileSync(jarPath);
  const entries = readZipEntries(buf);
  const classPrefixes = ['BOOT-INF/classes/', 'WEB-INF/classes/'];
  const libPrefixes = ['BOOT-INF/lib/', 'WEB-INF/lib/'];
  const isFat = entries.some((e) => classPrefixes.some((p) => e.name.startsWith(p)));
  if (!isFat) {
    return [jarPath];
  }
  const classesOut = join(outDir, 'classes');
  const libsOut = join(outDir, 'libs');
  mkdirSync(classesOut, { recursive: true });
  const matchJar = includeJars?.length ? picomatch(includeJars) : null;
  const result: string[] = [classesOut];

  for (const e of entries) {
    if (e.isDirectory) continue;
    const classPrefix = classPrefixes.find((p) => e.name.startsWith(p));
    if (classPrefix && e.name.endsWith('.class')) {
      const rel = safeRelPath(e.name.slice(classPrefix.length));
      if (!rel) continue;
      const dest = join(classesOut, rel);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, extractZipEntryData(buf, e));
      continue;
    }
    if (matchJar) {
      const libPrefix = libPrefixes.find((p) => e.name.startsWith(p));
      if (libPrefix && e.name.endsWith('.jar')) {
        const jarBase = basename(e.name.slice(libPrefix.length));
        if (matchJar(jarBase)) {
          mkdirSync(libsOut, { recursive: true });
          const dest = join(libsOut, jarBase);
          writeFileSync(dest, extractZipEntryData(buf, e));
          result.push(dest);
        }
      }
    }
  }
  return result;
}

function safeRelPath(rel: string): string | null {
  const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  return norm;
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
}

const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

function readZipEntries(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  const minOff = Math.max(0, buf.length - 65_557);
  for (let i = buf.length - 22; i >= minOff; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('invalid JAR/ZIP archive (missing end of central directory)');

  let cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);

  if ((cdOffset === 0xffffffff || cdSize === 0xffffffff) && eocd >= 20 && buf.readUInt32LE(eocd - 20) === ZIP64_EOCD_LOCATOR_SIG) {
    const zip64Off = Number(buf.readBigUInt64LE(eocd - 12));
    if (zip64Off >= 0 && zip64Off + 56 <= buf.length && buf.readUInt32LE(zip64Off) === ZIP64_EOCD_SIG) {
      cdSize = Number(buf.readBigUInt64LE(zip64Off + 40));
      cdOffset = Number(buf.readBigUInt64LE(zip64Off + 48));
    }
  }

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  while (pos + 46 <= end && pos + 46 <= buf.length) {
    if (buf.readUInt32LE(pos) !== CEN_SIG) break;
    const method = buf.readUInt16LE(pos + 10);
    let compSize = buf.readUInt32LE(pos + 20);
    let uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      let ep = pos + 46 + nameLen;
      const eEnd = ep + extraLen;
      while (ep + 4 <= eEnd) {
        const headerId = buf.readUInt16LE(ep);
        const dataSize = buf.readUInt16LE(ep + 2);
        if (headerId === 0x0001) {
          let zp = ep + 4;
          if (uncompSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            uncompSize = Number(buf.readBigUInt64LE(zp));
            zp += 8;
          }
          if (compSize === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            compSize = Number(buf.readBigUInt64LE(zp));
            zp += 8;
          }
          if (localOff === 0xffffffff && zp + 8 <= ep + 4 + dataSize) {
            localOff = Number(buf.readBigUInt64LE(zp));
          }
          break;
        }
        ep += 4 + dataSize;
      }
    }
    entries.push({
      name,
      method,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      localHeaderOffset: localOff,
      isDirectory: name.endsWith('/'),
    });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function extractZipEntryData(buf: Buffer, entry: ZipEntry): Buffer {
  const loc = entry.localHeaderOffset;
  if (loc + 30 > buf.length || buf.readUInt32LE(loc) !== LOC_SIG) {
    throw new Error(`corrupt ZIP local header for ${entry.name}`);
  }
  const nameLen = buf.readUInt16LE(loc + 26);
  const extraLen = buf.readUInt16LE(loc + 28);
  const dataStart = loc + 30 + nameLen + extraLen;
  const raw = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) {
    return raw;
  }
  if (entry.method === 8) {
    return inflateRawSync(raw);
  }
  throw new Error(`unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}
