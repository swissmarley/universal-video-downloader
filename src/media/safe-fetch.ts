/**
 * Network access for media inspection and stream assembly.
 *
 * Every request the extension makes on a page's behalf goes through here, so the rules
 * live in one place: only http(s), no private-network targets for public pages (checked
 * again after redirects), bounded time to first byte, bounded response sizes, and no
 * credentials unless the caller explicitly opts in.
 */
import { codeForHttpStatus, UvdError } from '../shared/errors';
import { checkFetchAllowed, redactUrl } from '../shared/url-utils';
import type { ByteRange } from './hls-parser';

export interface FetchPolicy {
  /** The page the media belongs to. Decides whether local-network targets are permitted. */
  pageUrl: string | undefined;
  fetchImpl?: typeof fetch;
  /** Defaults to 'omit'. 'include' is only useful (and only used) with host access. */
  credentials?: RequestCredentials;
  /** Time allowed until response headers arrive. */
  timeoutMs?: number;
  /**
   * Fetch failures without a response are indistinguishable from CORS rejections. When
   * the extension lacks host access that is the likely cause, and the caller sets this
   * so the user is told to grant access rather than to "check the connection".
   */
  blameAccessOnNetworkError?: boolean;
}

const DEFAULT_TIMEOUT_MS = 20_000;

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function assertAllowed(url: string, pageUrl: string | undefined): void {
  const check = checkFetchAllowed(url, pageUrl);
  if (!check.ok) throw new UvdError(check.code, { message: check.message });
}

/**
 * Returns a fetch-compatible function that enforces the policy. It resolves with the
 * response whatever its HTTP status; use {@link createStrictFetch} to reject non-2xx.
 */
export function createGuardedFetch(policy: FetchPolicy): typeof fetch {
  const fetchImpl = policy.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = policy.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = urlOf(input);
    assertAllowed(url, policy.pageUrl);

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signals = [timeout.signal];
    if (init.signal) signals.push(init.signal);

    let response: Response;
    try {
      response = await fetchImpl(input, {
        ...init,
        credentials: policy.credentials ?? 'omit',
        redirect: 'follow',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any(signals),
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      if (timeout.signal.aborted) throw new UvdError('TIMEOUT', { cause: error });
      if (error instanceof UvdError) throw error;
      throw new UvdError(policy.blameAccessOnNetworkError ? 'CROSS_ORIGIN' : 'NETWORK', {
        detail: error instanceof Error ? error.message : String(error),
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }

    // A permitted URL may redirect somewhere that is not. The redirected request has
    // already been sent (fetch cannot follow redirects manually), but its response is
    // discarded unread so nothing from the private network reaches the extension.
    if (response.url && response.url !== url) {
      const check = checkFetchAllowed(response.url, policy.pageUrl);
      if (!check.ok) {
        void response.body?.cancel().catch(() => {});
        throw new UvdError(check.code, { message: `The server redirected to an address that is not allowed. ${check.message}` });
      }
    }
    return response;
  };
}

/** Like {@link createGuardedFetch}, but rejects with a precise error for non-2xx responses. */
export function createStrictFetch(policy: FetchPolicy): typeof fetch {
  const guarded = createGuardedFetch(policy);
  return async (input, init) => {
    const response = await guarded(input, init);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      // Redacted here, at the source: the query string of a media URL is often an access token.
      throw new UvdError(codeForHttpStatus(response.status), { detail: `HTTP ${response.status} for ${redactUrl(urlOf(input))}` });
    }
    return response;
  };
}

/** Reads a body up to a limit. With `truncate`, stops quietly at the limit; otherwise rejects. */
export async function readCapped(response: Response, maxBytes: number, truncate: boolean): Promise<Uint8Array> {
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      if (truncate) return buffer.subarray(0, maxBytes);
      throw new UvdError('TOO_LARGE', { message: 'The server response is larger than expected.' });
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) {
        if (!truncate) throw new UvdError('TOO_LARGE', { message: 'The server response is larger than expected.' });
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface TextResult {
  text: string;
  /** URL after redirects; relative references must resolve against this. */
  finalUrl: string;
  contentType: string;
}

const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;

export async function fetchText(url: string, policy: FetchPolicy, options: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<TextResult> {
  const response = await createStrictFetch(policy)(url, { signal: options.signal });
  const bytes = await readCapped(response, options.maxBytes ?? MAX_MANIFEST_BYTES, false);
  return {
    text: new TextDecoder('utf-8').decode(bytes),
    finalUrl: response.url || url,
    contentType: response.headers.get('content-type') ?? '',
  };
}

export interface RangeResult {
  bytes: Uint8Array;
  status: number;
  contentType: string;
  /** Size of the whole resource, when the server reported it. */
  totalBytes?: number;
  acceptsRanges: boolean;
  finalUrl: string;
}

function totalFromHeaders(response: Response): number | undefined {
  const contentRange = response.headers.get('content-range');
  const match = contentRange ? /\/(\d+)\s*$/.exec(contentRange) : null;
  if (match) return Number(match[1]);
  if (response.status === 200) {
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > 0) return length;
  }
  return undefined;
}

/**
 * Fetches a byte range. Servers that ignore Range and answer 200 are tolerated when the
 * range starts at zero (only the requested prefix is read, then the body is cancelled);
 * otherwise the request fails, because the bytes would be the wrong ones.
 */
export async function fetchRange(url: string, range: ByteRange, policy: FetchPolicy, options: { signal?: AbortSignal; strict?: boolean } = {}): Promise<RangeResult> {
  const fetcher = options.strict === false ? createGuardedFetch(policy) : createStrictFetch(policy);
  const response = await fetcher(url, {
    headers: { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` },
    signal: options.signal,
  });
  if (response.ok && response.status !== 206 && range.offset > 0) {
    void response.body?.cancel().catch(() => {});
    throw new UvdError('UNSUPPORTED_FORMAT', { message: 'The media server does not support partial requests, which this stream layout needs.' });
  }
  const bytes = response.ok ? await readCapped(response, range.length, true) : new Uint8Array(0);
  if (!response.ok) void response.body?.cancel().catch(() => {});
  const result: RangeResult = {
    bytes,
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    acceptsRanges: response.status === 206 || /bytes/i.test(response.headers.get('accept-ranges') ?? ''),
    finalUrl: response.url || url,
  };
  const total = totalFromHeaders(response);
  if (total !== undefined) result.totalBytes = total;
  return result;
}
