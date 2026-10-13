/**
 * Local HTTP server for tests. Serves tests/fixtures with Range support and a few
 * special routes that simulate awkward real-world servers. Used by both the Vitest
 * integration tests and the Playwright end-to-end tests, so no test touches the internet.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
};

export interface RequestRecord {
  method: string;
  path: string;
  query: string;
  range?: string;
  at: number;
}

export interface FixtureServer {
  origin: string;
  port: number;
  /** Every request received, in order. */
  requests: RequestRecord[];
  /** Paths (without query) that answer 404, to simulate missing segments. */
  failPaths: Set<string>;
  /** Paths (without query) that answer 403, to simulate expired or forbidden media. */
  forbiddenPaths: Set<string>;
  /** When false, responses carry no CORS headers. */
  cors: boolean;
  url(path: string): string;
  reset(): void;
  close(): Promise<void>;
}

function sendFile(req: IncomingMessage, res: ServerResponse, file: string, contentType: string, headers: Record<string, string>): void {
  const size = statSync(file).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  const common = { ...headers, 'content-type': contentType, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  if (range) {
    const start = Number(range[1]);
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || end < start) {
      res.writeHead(416, { ...common, 'content-range': `bytes */${size}` }).end();
      return;
    }
    res.writeHead(206, { ...common, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) });
    if (req.method === 'HEAD') res.end();
    else createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...common, 'content-length': String(size) });
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const state = {
    requests: [] as RequestRecord[],
    failPaths: new Set<string>(),
    forbiddenPaths: new Set<string>(),
    cors: true,
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.invalid');
    const path = decodeURIComponent(url.pathname);
    const record: RequestRecord = { method: req.method ?? 'GET', path, query: url.search, at: Date.now() };
    if (req.headers.range) record.range = req.headers.range;
    state.requests.push(record);

    const headers: Record<string, string> = {};
    if (state.cors) {
      headers['access-control-allow-origin'] = '*';
      headers['access-control-allow-headers'] = 'range';
      headers['access-control-expose-headers'] = 'content-range, content-length, accept-ranges';
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, headers).end();
      return;
    }
    if (state.failPaths.has(path)) {
      res.writeHead(404, { ...headers, 'content-type': 'text/plain' }).end('not found');
      return;
    }
    if (state.forbiddenPaths.has(path)) {
      res.writeHead(403, { ...headers, 'content-type': 'text/plain' }).end('forbidden');
      return;
    }

    // --- Special routes -------------------------------------------------------------------
    if (path === '/opaque/video') {
      // A media file behind a URL with no extension; only the MIME type reveals it.
      sendFile(req, res, join(FIXTURES_DIR, 'media', 'sample.mp4'), 'video/mp4', headers);
      return;
    }
    if (path === '/opaque/untyped') {
      // No extension and a useless MIME type: only the bytes reveal what it is.
      sendFile(req, res, join(FIXTURES_DIR, 'media', 'sample.mp4'), 'application/octet-stream', headers);
      return;
    }
    if (path === '/fake/login.mp4') {
      // Looks like a video by name, but the server answers with an HTML page.
      res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><html><body>Please sign in</body></html>');
      return;
    }
    if (path === '/redirect') {
      res.writeHead(302, { ...headers, location: url.searchParams.get('to') ?? '/' }).end();
      return;
    }
    if (path.startsWith('/no-range/')) {
      // A server that ignores Range requests.
      const target = join(FIXTURES_DIR, normalize(path.slice('/no-range/'.length)));
      if (!existsSync(target)) {
        res.writeHead(404, headers).end();
        return;
      }
      res.writeHead(200, { ...headers, 'content-type': MIME[extname(target)] ?? 'application/octet-stream', 'content-length': String(statSync(target).size) });
      createReadStream(target).pipe(res);
      return;
    }

    // --- Static files ---------------------------------------------------------------------
    const relative = normalize(path).replace(/^([/\\])+/, '');
    const file = join(FIXTURES_DIR, relative);
    const insideRoot = file === FIXTURES_DIR || file.startsWith(FIXTURES_DIR + sep);
    // Never serve AppleDouble sidecars or other dotfiles.
    const hidden = relative.split(/[/\\]/).some((part) => part.startsWith('.'));
    if (!insideRoot || hidden || basename(file).startsWith('._') || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { ...headers, 'content-type': 'text/plain' }).end('not found');
      return;
    }
    sendFile(req, res, file, MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', headers);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    origin,
    port,
    requests: state.requests,
    failPaths: state.failPaths,
    forbiddenPaths: state.forbiddenPaths,
    get cors() {
      return state.cors;
    },
    set cors(value: boolean) {
      state.cors = value;
    },
    url: (path: string) => `${origin}${path.startsWith('/') ? path : `/${path}`}`,
    reset() {
      state.requests.length = 0;
      state.failPaths.clear();
      state.forbiddenPaths.clear();
      state.cors = true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
