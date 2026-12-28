import { CdpClient } from './cdp.js';
import type { V8Script } from '../coverage/v8.js';

export interface InspectorScript extends V8Script {
  /** The script's text, read while the process was still running. */
  source: string;
}

interface Target {
  endpoint: string;
  client: CdpClient;
  /** Server scripts the process has loaded: url by scriptId. */
  loaded: Map<string, string>;
}

/** Reading the text of scripts that never ran is extra: stop after this long. */
const IDLE_MS = 5000;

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
  /**
   * Filled by `collect({ idle: true })`: server scripts that are loaded but that V8 reported nothing for, each
   * with a single range that never ran. `v8ToLines` over them gives every line they map to as not covered, which
   * tells "nothing ran" apart from "nothing maps to the repo".
   */
  idle: InspectorScript[] = [];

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
          const loaded = new Map<string, string>();
          client.onEvent?.('Debugger.scriptParsed', (p: any) => {
            if (typeof p?.scriptId === 'string' && isServerSourceUrl(p.url)) loaded.set(p.scriptId, p.url);
          });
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
          this.targets.push({ endpoint, client, loaded });
        }
      } catch {
        this.unreachable.push(endpoint);
      }
    }
    if (!this.targets.length) throw new Error(`no Node inspector answered on ${this.endpoints.join(', ')}`);
  }

  /** Read what ran since `start`, with script text, then stop measuring. */
  async collect(opts: { idle?: boolean } = {}): Promise<InspectorScript[]> {
    this.idle = [];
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
        if (opts.idle) await this.readIdle(t, new Set((taken?.result ?? []).map((s: any) => s.scriptId)));
      } catch {
        // one dead replica must not lose the others' data
        this.unreachable.push(t.endpoint);
      } finally {
        t.client.close();
      }
    }
    return out;
  }

  private async readIdle(t: Target, ran: Set<string>): Promise<void> {
    const deadline = Date.now() + IDLE_MS;
    for (const [scriptId, url] of t.loaded) {
      if (ran.has(scriptId)) continue;
      const left = deadline - Date.now();
      if (left <= 0) return;
      try {
        const src = await t.client.send('Debugger.getScriptSource', { scriptId }, left);
        const source: string | undefined = src?.scriptSource;
        if (!source) continue;
        const ranges = [{ startOffset: 0, endOffset: source.length, count: 0 }];
        this.idle.push({ url, scriptId, source, functions: [{ functionName: '', ranges }] });
      } catch {
        // the script was collected before we could read it
      }
    }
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

export interface SampledInspectorScript {
  url: string;
  scriptId: string;
  source?: string;
}

/**
 * Non-destructive inspector check for `coverage doctor`: connects briefly with `Debugger.enable` (never touches
 * `Profiler`), collects `Debugger.scriptParsed` events, fetches `scriptSource` for a handful of server scripts,
 * and disconnects cleanly.
 */
export async function probeNodeInspectorScripts(
  endpoint: string,
  opts: {
    fetchJson?: FetchJson;
    connect?: (url: string) => Promise<CdpClient>;
    maxSources?: number;
    settleMs?: number;
  } = {},
): Promise<SampledInspectorScript[]> {
  const { host, port } = split(endpoint);
  const fetchJson = opts.fetchJson ?? defaultFetchJson;
  const connect = opts.connect ?? ((u: string) => CdpClient.connect(u));
  const maxSources = opts.maxSources ?? 8;
  const settleMs = opts.settleMs ?? 150;
  const list: any[] = await fetchJson(`http://${host}:${port}/json/list`);
  const seen = new Map<string, { url: string; scriptId: string }>();
  const out: SampledInspectorScript[] = [];

  for (const t of list) {
    if (!t.webSocketDebuggerUrl) continue;
    const wsUrl = String(t.webSocketDebuggerUrl).replace(/^ws:\/\/[^/]+/, `ws://${host}:${port}`);
    const client = await connect(wsUrl);
    try {
      const removeListener = client.onEvent?.('Debugger.scriptParsed', (params: any) => {
        const url = typeof params?.url === 'string' ? params.url : '';
        const scriptId = typeof params?.scriptId === 'string' ? params.scriptId : '';
        if (scriptId && isServerSourceUrl(url) && !seen.has(url)) {
          seen.set(url, { url, scriptId });
        }
      });
      await client.send('Debugger.enable', undefined, CALL_MS);
      if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
      removeListener?.();
      let fetched = 0;
      for (const entry of seen.values()) {
        if (out.some((x) => x.url === entry.url)) continue;
        let source: string | undefined;
        if (fetched < maxSources) {
          try {
            const src = await client.send('Debugger.getScriptSource', { scriptId: entry.scriptId }, CALL_MS);
            if (typeof src?.scriptSource === 'string') {
              source = src.scriptSource;
              fetched++;
            }
          } catch {
            /* ignore transient script collect */
          }
        }
        out.push({ url: entry.url, scriptId: entry.scriptId, source });
      }
      await client.send('Debugger.disable', undefined, CALL_MS).catch(() => undefined);
    } finally {
      client.close();
    }
  }
  return out;
}
