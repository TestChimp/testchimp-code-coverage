import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface SourceMapRef {
  /** `data:` URI payload decoded to JSON text, or a (decoded) reference to resolve. */
  inlineJson?: string;
  ref?: string;
}

/** A line that is only the annotation. */
const OWN_LINE = /^\/\/[#@]\s*sourceMappingURL=(\S+)$/;
/** The annotation after code. A quote or backtick after it means it is text inside a string. */
const AFTER_CODE = /\/\/[#@]\s*sourceMappingURL=([^\s'"`]+)$/;

/**
 * The URL named by the script's trailing `sourceMappingURL` comment. Read from the end, past blank lines and
 * comments, up to the last line of code: the same text earlier in the file (a string, a template that writes a
 * source map) is not the script's map.
 */
function trailingSourceMappingUrl(source: string): string | null {
  let end = source.length;
  for (;;) {
    while (end > 0 && /\s/.test(source[end - 1])) end--;
    if (end === 0) return null;
    let start = end;
    while (start > 0 && source[start - 1] !== '\n' && source[start - 1] !== '\r') start--;
    const line = source.slice(start, end).trimStart();
    const lineComment = line.startsWith('//');
    const own = lineComment ? OWN_LINE.exec(line) : null;
    if (own) return own[1];
    if (line.endsWith('*/')) {
      const open = source.lastIndexOf('/*', end - 3);
      if (open < 0) return null;
      end = open;
    } else if (lineComment) {
      end = start;
    } else {
      return AFTER_CODE.exec(line)?.[1] ?? null;
    }
  }
}

export function extractSourceMapRef(source: string): SourceMapRef | null {
  const last = trailingSourceMappingUrl(source);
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
  if (scriptIsFile && !/^file:/.test(r)) {
    const built = nextBuildCopyOf(scriptPath);
    // `output: 'standalone'` copies the server chunks but not their maps. Borrow the map of the build output only
    // when that file is byte for byte the script that is running.
    if (built && io.readFile(built) === source) {
      const mapPath = resolve(dirname(built), r);
      const text = io.readFile(mapPath);
      if (text) return { json: JSON.parse(text), mapUrl: mapPath };
    }
  }
  const abs = r.startsWith('file://') ? fileURLToPath(r) : resolve(dirname(scriptPath), r);
  const localAbs = io.resolveLocalPath ? io.resolveLocalPath(abs) ?? abs : abs;
  const text = io.readFile(localAbs) ?? (localAbs !== abs ? io.readFile(abs) : undefined);
  return text ? { json: JSON.parse(text), mapUrl: abs } : null;
}

/**
 * For a script under `.next/standalone`, the `.next` file it was copied from. In a monorepo the standalone folder
 * repeats the app's path (`apps/web/.next/standalone/apps/web/.next/...`).
 */
function nextBuildCopyOf(scriptPath: string): string | undefined {
  const m = /^(.*)\/\.next\/standalone\/(.*)$/.exec(scriptPath.replace(/\\/g, '/'));
  if (!m) return undefined;
  const [, appDir, rest] = m;
  const at = `/${rest}`.indexOf('/.next/');
  if (at < 0) return undefined;
  const nested = rest.slice(0, Math.max(0, at - 1));
  if (nested && !appDir.endsWith(`/${nested}`)) return undefined;
  return `${appDir}/${rest.slice(at)}`;
}

export function fileUrlOf(absPath: string): string {
  return pathToFileURL(absPath).toString();
}
