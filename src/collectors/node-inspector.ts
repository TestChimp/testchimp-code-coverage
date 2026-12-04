import { CdpClient } from './cdp.js';
import type { V8Script } from '../coverage/v8.js';

export interface InspectorScript extends V8Script {
  /** The script's text, read while the process was still running. */
  source: string;
}

interface Target {
  endpoint: string;
  client: CdpClient;
}

function split(endpoint: string): { host: string; port: number } {
  const m = /^(?:[a-z]+:\/\/)?([^:/]+):(\d+)/i.exec(endpoint.trim());
  if (!m) throw new Error(`bad inspector endpoint "${endpoint}" (expected host:port)`);
  return { host: m[1], port: Number(m[2]) };
}

/** Per-call deadline: a paused inspector (--inspect-brk) never answers, and must not stall the test run. */
const CALL_MS = 8000;

export type FetchJson = (url: string) => Promise<any>;

const defaultFetchJson: FetchJson = async (url) => {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
};

/** A script worth reading: a real file that is not a dependency. */
export function isServerSourceUrl(url: string | undefined): boolean {
  return !!url && url.startsWith('file://') && !/\/node_modules\//.test(url);
}

/**
 * Coverage from one or more Node inspectors (`NODE_OPTIONS=--inspect=127.0.0.1:9229`). `start` resets the
 * counters (so each batch measures only its own run) and `collect` reads them. Endpoints that do not answer
 * are reported, not fatal: Next.js, for example, only opens an inspector in the processes you asked for.
 */
export class NodeInspectorCollector {
  private targets: Target[] = [];
  readonly unreachable: string[] = [];

  constructor(
    private readonly endpoints: string[],
    private readonly fetchJson: FetchJson = defaultFetchJson,
    private readonly connect: (url: string) => Promise<CdpClient> = (u) => CdpClient.connect(u),
  ) {}

  async start(): Promise<void> {
    for (const endpoint of this.endpoints) {
      const { host, port } = split(endpoint);
      try {
        const list: any[] = await this.fetchJson(`http://${host}:${port}/json/list`);
        for (const t of list) {
          if (!t.webSocketDebuggerUrl) continue;
          // The URL carries whatever host the process believes it has; reach it where we found it.
          const wsUrl = String(t.webSocketDebuggerUrl).replace(/^ws:\/\/[^/]+/, `ws://${host}:${port}`);
          const client = await this.connect(wsUrl);
          try {
            await client.send('Profiler.enable', undefined, CALL_MS);
            await client.send('Debugger.enable', undefined, CALL_MS);
            // Do not "take" once here to clear a prior client's counters: in binary mode that makes V8 stop reporting
            // functions that had already run, so their later calls would be missed.
            await client.send('Profiler.startPreciseCoverage', { callCount: false, detailed: true }, CALL_MS);
          } catch (e) {
            client.close();
            throw e;
          }
          this.targets.push({ endpoint, client });
        }
      } catch {
        this.unreachable.push(endpoint);
      }
    }
    if (!this.targets.length) throw new Error(`no Node inspector answered on ${this.endpoints.join(', ')}`);
  }

  /** Read what ran since `start`, with script text, then stop measuring. */
  async collect(): Promise<InspectorScript[]> {
    const out: InspectorScript[] = [];
    const targets = this.targets;
    this.targets = [];
    for (const t of targets) {
      try {
        const taken = await t.client.send('Profiler.takePreciseCoverage', undefined, CALL_MS);
        for (const s of taken?.result ?? []) {
          if (!isServerSourceUrl(s.url)) continue;
          try {
            const src = await t.client.send('Debugger.getScriptSource', { scriptId: s.scriptId }, CALL_MS);
            if (src?.scriptSource) out.push({ url: s.url, scriptId: s.scriptId, functions: s.functions, source: src.scriptSource });
          } catch {
            // the script was collected before we could read it
          }
        }
        await t.client.send('Profiler.stopPreciseCoverage', undefined, CALL_MS).catch(() => undefined);
      } catch {
        // one dead replica must not lose the others' data
        this.unreachable.push(t.endpoint);
      } finally {
        t.client.close();
      }
    }
    return out;
  }

  /** Drop measurement without reading it (batch aborted). */
  async discard(): Promise<void> {
    for (const t of this.targets) {
      await t.client.send('Profiler.stopPreciseCoverage').catch(() => undefined);
      t.client.close();
    }
    this.targets = [];
  }
}
