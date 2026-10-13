import type { UserError } from './types';
import { redactUrlsInText } from './url-utils';

/** Stable machine-readable failure codes. */
export type ErrorCode =
  | 'INVALID_URL'
  | 'UNSAFE_URL'
  | 'PRIVATE_NETWORK'
  | 'NETWORK'
  | 'TIMEOUT'
  | 'HTTP_STATUS'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'EXPIRED'
  | 'CROSS_ORIGIN'
  | 'PROTECTED'
  | 'ENCRYPTED'
  | 'LIVE'
  | 'MALFORMED_MANIFEST'
  | 'MISSING_SEGMENTS'
  | 'UNSUPPORTED_CODEC'
  | 'UNSUPPORTED_FORMAT'
  | 'CONVERSION_FAILED'
  | 'OUTPUT_INVALID'
  | 'TOO_LARGE'
  | 'CANCELLED'
  | 'NO_ACCESS'
  | 'RESTRICTED_PAGE'
  | 'TAB_CLOSED'
  | 'NAVIGATED'
  | 'INTERRUPTED'
  | 'DOWNLOAD_FAILED'
  | 'DISK'
  | 'NOT_FOUND_ITEM'
  | 'BAD_REQUEST'
  | 'INTERNAL';

interface ErrorText {
  message: string;
  suggestion?: string;
}

const DEFAULTS: Record<ErrorCode, ErrorText> = {
  INVALID_URL: { message: 'The media address is not a valid URL.', suggestion: 'Rescan the page; the player may not have finished loading.' },
  UNSAFE_URL: { message: 'The media address uses a scheme that cannot be downloaded safely.', suggestion: 'Only http and https sources can be downloaded.' },
  PRIVATE_NETWORK: {
    message: 'The source points at a private or local network address, which is blocked for pages on the public internet.',
    suggestion: 'This protects devices on your network. Open the media from a page on the same network if this is intended.',
  },
  NETWORK: { message: 'The network request failed.', suggestion: 'Check your connection and try again.' },
  TIMEOUT: { message: 'The server took too long to respond.', suggestion: 'Try again; the server may be busy.' },
  HTTP_STATUS: { message: 'The server returned an error.', suggestion: 'Reload the page and rescan to get a fresh address.' },
  FORBIDDEN: {
    message: 'The server refused access to this media.',
    suggestion: 'It may need you to be signed in, or the link may only work from the original page. Reload the page, start playback, and rescan.',
  },
  NOT_FOUND: { message: 'The media was not found on the server.', suggestion: 'Reload the page and rescan; the address may have changed.' },
  EXPIRED: {
    message: 'The media address has expired.',
    suggestion: 'Temporary links stop working after a while. Reload the page, start playback, and rescan.',
  },
  CROSS_ORIGIN: {
    message: 'The browser blocked this request because the extension has no access to the media server.',
    suggestion: 'Allow access to all sites (Settings or the banner in this popup), then try again.',
  },
  PROTECTED: {
    message: 'This content is protected by DRM and cannot be downloaded.',
    suggestion: 'This extension does not bypass content protection.',
  },
  ENCRYPTED: {
    message: 'This stream is encrypted and cannot be downloaded.',
    suggestion: 'This extension does not decrypt protected streams.',
  },
  LIVE: {
    message: 'This is a live stream with no defined end, so there is no complete video to download.',
    suggestion: 'Live recording is not supported. If a replay is published later, scan that page instead.',
  },
  MALFORMED_MANIFEST: { message: 'The stream manifest could not be understood.', suggestion: 'Reload the page and rescan.' },
  MISSING_SEGMENTS: {
    message: 'Part of the stream could not be fetched, so a complete file cannot be produced.',
    suggestion: 'Try again; if it keeps failing, some segments are no longer available.',
  },
  UNSUPPORTED_CODEC: {
    message: 'The video uses a codec that cannot be placed in an MP4 file by this browser.',
    suggestion: 'Download the original format instead, if offered.',
  },
  UNSUPPORTED_FORMAT: { message: 'This stream layout is not supported.', suggestion: 'Download the original format instead, if offered.' },
  CONVERSION_FAILED: { message: 'Converting the media to MP4 failed.', suggestion: 'Download the original format instead, if offered.' },
  OUTPUT_INVALID: {
    message: 'The result did not pass validation as a playable video file, so it was not saved as a finished download.',
    suggestion: 'Reload the page and try again.',
  },
  TOO_LARGE: { message: 'The stream is larger than the limit this extension will assemble.', suggestion: 'Choose a lower quality.' },
  CANCELLED: { message: 'The download was cancelled.' },
  NO_ACCESS: {
    message: 'The extension does not have access to this page.',
    suggestion: 'Click the extension icon while the page is the active tab, or allow access to all sites.',
  },
  RESTRICTED_PAGE: {
    message: 'Chrome does not allow extensions to run on this page.',
    suggestion: 'Browser pages, the Chrome Web Store and local files without file access cannot be scanned.',
  },
  TAB_CLOSED: { message: 'The tab was closed before the scan finished.' },
  NAVIGATED: { message: 'The page changed while it was being scanned, so the results were discarded.', suggestion: 'Scan again.' },
  INTERRUPTED: {
    message: 'The browser stopped the background process before this download finished.',
    suggestion: 'Start the download again and keep the browser open until it completes.',
  },
  DOWNLOAD_FAILED: { message: 'The browser could not complete the download.', suggestion: 'Try again.' },
  DISK: { message: 'The file could not be written to disk.', suggestion: 'Check free space and the download folder, then try again.' },
  NOT_FOUND_ITEM: { message: 'That video is no longer in the scan results.', suggestion: 'Scan the page again.' },
  BAD_REQUEST: { message: 'The request was not understood.' },
  INTERNAL: { message: 'Something went wrong inside the extension.', suggestion: 'Try again. If it keeps happening, enable developer logging in Settings.' },
};

/** An error that carries a code and user-facing text. */
export class UvdError extends Error {
  readonly code: ErrorCode;
  readonly suggestion?: string;
  readonly detail?: string;

  constructor(code: ErrorCode, options: { message?: string; suggestion?: string; detail?: string; cause?: unknown } = {}) {
    super(options.message ?? DEFAULTS[code].message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'UvdError';
    this.code = code;
    this.suggestion = options.suggestion ?? DEFAULTS[code].suggestion;
    // Details often quote third-party error text. Whatever its origin, no URL in it keeps
    // its query string: that is where access tokens live.
    this.detail = options.detail === undefined ? undefined : redactUrlsInText(options.detail);
  }
}

export function userError(code: ErrorCode, overrides: Partial<Omit<UserError, 'code'>> = {}): UserError {
  const base = DEFAULTS[code];
  const result: UserError = { code, message: overrides.message ?? base.message };
  const suggestion = overrides.suggestion ?? base.suggestion;
  if (suggestion) result.suggestion = suggestion;
  if (overrides.detail) result.detail = redactUrlsInText(overrides.detail);
  return result;
}

/** Maps an HTTP status to the most specific code. */
export function codeForHttpStatus(status: number): ErrorCode {
  if (status === 401 || status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  if (status === 410) return 'EXPIRED';
  if (status === 408 || status === 504) return 'TIMEOUT';
  return 'HTTP_STATUS';
}

/** Converts anything thrown into a serialisable, redacted error for the UI. */
export function toUserError(error: unknown, fallback: ErrorCode = 'INTERNAL'): UserError {
  if (error instanceof UvdError) {
    return userError(error.code, { message: error.message, suggestion: error.suggestion, detail: error.detail });
  }
  if (isUserError(error)) {
    return { ...error };
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    return userError('CANCELLED');
  }
  if (error instanceof DOMException && (error.name === 'QuotaExceededError' || error.name === 'NoModificationAllowedError')) {
    return userError('DISK', { detail: error.message });
  }
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return userError(fallback, { detail });
}

export function isUserError(value: unknown): value is UserError {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as UserError).code === 'string' &&
    typeof (value as UserError).message === 'string' &&
    !(value instanceof Error)
  );
}

/**
 * Maps chrome.downloads interruption reasons to user errors.
 * https://developer.chrome.com/docs/extensions/reference/api/downloads#type-InterruptReason
 */
export function userErrorForInterruptReason(reason: string | undefined): UserError {
  const detail = reason ? `Browser reported: ${reason}` : undefined;
  switch (reason) {
    case 'USER_CANCELED':
    case 'USER_SHUTDOWN':
      return userError('CANCELLED', { detail });
    case 'SERVER_FORBIDDEN':
    case 'SERVER_UNAUTHORIZED':
    case 'SERVER_CERT_PROBLEM':
      return userError('FORBIDDEN', { detail });
    case 'SERVER_BAD_CONTENT':
      return userError('NOT_FOUND', { detail });
    case 'NETWORK_TIMEOUT':
      return userError('TIMEOUT', { detail });
    case 'NETWORK_FAILED':
    case 'NETWORK_DISCONNECTED':
    case 'NETWORK_SERVER_DOWN':
    case 'NETWORK_INVALID_REQUEST':
    case 'SERVER_FAILED':
    case 'SERVER_UNREACHABLE':
    case 'SERVER_NO_RANGE':
    case 'SERVER_CONTENT_LENGTH_MISMATCH':
    case 'SERVER_CROSS_ORIGIN_REDIRECT':
      return userError('NETWORK', {
        detail,
        suggestion: 'The connection dropped or the server stopped responding. Reload the page, rescan, and try again.',
      });
    case 'FILE_NO_SPACE':
    case 'FILE_ACCESS_DENIED':
    case 'FILE_NAME_TOO_LONG':
    case 'FILE_TOO_LARGE':
    case 'FILE_FAILED':
    case 'FILE_TRANSIENT_ERROR':
    case 'FILE_TOO_SHORT':
    case 'FILE_HASH_MISMATCH':
    case 'FILE_SAME_AS_SOURCE':
      return userError('DISK', { detail });
    case 'FILE_VIRUS_INFECTED':
    case 'FILE_BLOCKED':
    case 'FILE_SECURITY_CHECK_FAILED':
      return userError('DOWNLOAD_FAILED', {
        message: 'The browser blocked this download.',
        suggestion: 'Check chrome://downloads for details.',
        detail,
      });
    default:
      return userError('DOWNLOAD_FAILED', { detail });
  }
}
