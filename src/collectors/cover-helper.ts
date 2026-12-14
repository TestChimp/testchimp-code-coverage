import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Client for the TestChimp cover helper protocol v1 (shared by Go and Rust).
 * Endpoints are `host:port` (no scheme).
 */
export interface HelperStatus {
  protocol: 1;
  runtime: 'go' | 'rust';
  ready: boolean;
  detail: string;
}

export class HelperError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'HelperError';
    this.status = status;
  }
}

const TIMEOUT_MS = 15_000;

function url(endpoint: string, path: string): string {
  return `http://${endpoint}/testchimp/cover/${path}`;
}

async function call(endpoint: string, path: string, method: 'GET' | 'POST', fetchImpl: typeof fetch): Promise<Response> {
  try {
    return await fetchImpl(url(endpoint, path), { method, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new HelperError(`cover helper at ${endpoint} unreachable: ${(e as Error).message}`);
  }
}

async function errorText(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: unknown };
    if (typeof j.error === 'string' && j.error) return j.error;
  } catch {
    /* not JSON */
  }
  return text.trim().slice(0, 200) || res.statusText;
}

async function readJson(endpoint: string, path: string, res: Response): Promise<unknown> {
  if (!res.ok) throw new HelperError(`cover helper ${path} at ${endpoint} failed (${res.status}): ${await errorText(res)}`, res.status);
  try {
    return await res.json();
  } catch (e) {
    throw new HelperError(`cover helper ${path} at ${endpoint} returned invalid JSON: ${(e as Error).message}`, res.status);
  }
}

export async function helperStatus(endpoint: string, fetchImpl: typeof fetch = fetch): Promise<HelperStatus> {
  const body = (await readJson(endpoint, 'status', await call(endpoint, 'status', 'GET', fetchImpl))) as Partial<HelperStatus> | null;
  if (!body || body.protocol !== 1) {
    throw new HelperError(`cover helper at ${endpoint} speaks protocol ${String(body?.protocol)}, expected 1`);
  }
  return body as HelperStatus;
}

export async function helperReset(endpoint: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await call(endpoint, 'reset', 'POST', fetchImpl);
  if (res.status === 204 || res.ok) return;
  throw new HelperError(`cover helper reset at ${endpoint} failed (${res.status}): ${await errorText(res)}`, res.status);
}

/** Download the snapshot files into `destDir` (created if missing). Every name is validated before any file is written. */
export async function helperSnapshot(
  endpoint: string,
  destDir: string,
  allowedName: RegExp,
  fetchImpl: typeof fetch = fetch,
): Promise<string[]> {
  const body = (await readJson(endpoint, 'snapshot', await call(endpoint, 'snapshot', 'GET', fetchImpl))) as {
    protocol?: unknown;
    files?: unknown;
  } | null;
  if (!body || body.protocol !== 1) {
    throw new HelperError(`cover helper at ${endpoint} speaks protocol ${String(body?.protocol)}, expected 1`);
  }
  if (!Array.isArray(body.files)) throw new HelperError(`cover helper snapshot at ${endpoint} has no "files" array`);
  const files = body.files as Array<{ name?: unknown; data?: unknown }>;
  for (const f of files) {
    const name = f?.name;
    if (typeof name !== 'string' || name.includes('/') || name.includes('\\') || !allowedName.test(name)) {
      throw new HelperError(`cover helper snapshot has a disallowed file name: ${JSON.stringify(name)}`);
    }
    if (typeof f.data !== 'string') throw new HelperError(`cover helper snapshot file "${name}" has no base64 data`);
  }
  await mkdir(destDir, { recursive: true });
  const paths: string[] = [];
  for (const f of files) {
    const path = join(destDir, f.name as string);
    await writeFile(path, Buffer.from(f.data as string, 'base64'));
    paths.push(path);
  }
  return paths;
}
