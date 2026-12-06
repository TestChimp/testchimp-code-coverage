import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface SourceMapRef {
  /** `data:` URI payload decoded to JSON text, or a (decoded) reference to resolve. */
  inlineJson?: string;
  ref?: string;
}

/** Last `//# sourceMappingURL=` in the script, percent-decoded (turbopack encodes `[` and `]`). */
export function extractSourceMapRef(source: string): SourceMapRef | null {
  const re = /\/\/[#@]\s*sourceMappingURL=([^\s]+)\s*$/gm;
  let last: string | null = null;
  for (let m = re.exec(source); m; m = re.exec(source)) last = m[1];
  if (!last) return null;
  const data = /^data:[^,]*?(;base64)?,(.*)$/s.exec(last);
  if (data) {
    const payload = data[1] ? Buffer.from(data[2], 'base64').toString('utf8') : decodeURIComponent(data[2]);
    return { inlineJson: payload };
  }
  try {
    return { ref: decodeURIComponent(last) };
  } catch {
    return { ref: last };
  }
}

export interface LoadedMap {
  json: any;
  /** Absolute file path or URL that relative `sources` entries resolve against. */
  mapUrl: string;
}

export interface MapIO {
  readFile(absPath: string): string | undefined;
  /** Fetch text from an http(s) URL (served source maps). Optional. */
  fetchText?(url: string): Promise<string | undefined>;
  /**
   * Optional path translator for external source maps of containerized scripts: converts a container
   * script/map path (e.g. `/app/dist/server.js.map`) to a host filesystem path where `readFile` can find it.
   */
  resolveLocalPath?(absPath: string): string | undefined;
}

/** Resolve a script URL (file:// or http(s)://) to the source map JSON, or null. */
export async function loadSourceMap(scriptUrl: string, source: string, io: MapIO): Promise<LoadedMap | null> {
  const ref = extractSourceMapRef(source);
  if (!ref) return null;
  const scriptIsFile = scriptUrl.startsWith('file://') || scriptUrl.startsWith('/');
  const scriptPath = scriptUrl.startsWith('file://') ? fileURLToPath(scriptUrl) : scriptUrl;

  if (ref.inlineJson !== undefined) {
    return { json: JSON.parse(ref.inlineJson), mapUrl: scriptIsFile ? scriptPath : scriptUrl };
  }
  const r = ref.ref!;
  if (/^https?:\/\//.test(r) || (!scriptIsFile && /^https?:\/\//.test(scriptUrl))) {
    const url = /^https?:\/\//.test(r) ? r : new URL(r, scriptUrl).toString();
    const text = await io.fetchText?.(url);
    return text ? { json: JSON.parse(text), mapUrl: url } : null;
  }
  const abs = r.startsWith('file://') ? fileURLToPath(r) : resolve(dirname(scriptPath), r);
  const localAbs = io.resolveLocalPath ? io.resolveLocalPath(abs) ?? abs : abs;
  const text = io.readFile(localAbs) ?? (localAbs !== abs ? io.readFile(abs) : undefined);
  return text ? { json: JSON.parse(text), mapUrl: abs } : null;
}

export function fileUrlOf(absPath: string): string {
  return pathToFileURL(absPath).toString();
}
