import { redactUrlsInText } from './url-utils';

/**
 * Logging with two rules:
 *  1. `debug` output is silent unless developer logging is switched on in Settings.
 *  2. Nothing that reaches the console may contain a query string, fragment or credential.
 *     Every argument is redacted, in every mode, because signed media URLs carry tokens.
 */

let debugEnabled = false;

export function setDebugLogging(enabled: boolean): void {
  debugEnabled = enabled;
}

export function isDebugLogging(): boolean {
  return debugEnabled;
}

const MAX_DEPTH = 4;

/** Returns a copy of `value` that is safe to print. Exported for tests. */
export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactUrlsInText(value);
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return `${value.name}: ${redactUrlsInText(value.message)}`;
  }
  if (value instanceof URL) return redactUrlsInText(value.href);
  if (depth >= MAX_DEPTH) return '[…]';
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeLogValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    // Header-like fields are dropped outright rather than redacted.
    if (/^(cookie|set-cookie|authorization|proxy-authorization|token|password|secret)$/i.test(key)) {
      out[key] = '[redacted]';
    } else {
      out[key] = sanitizeLogValue(item, depth + 1);
    }
  }
  return out;
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export function createLogger(scope: string): Logger {
  const prefix = `[UVD:${scope}]`;
  const clean = (args: unknown[]) => args.map((arg) => sanitizeLogValue(arg));
  return {
    debug: (...args) => {
      if (debugEnabled) console.debug(prefix, ...clean(args));
    },
    info: (...args) => {
      if (debugEnabled) console.info(prefix, ...clean(args));
    },
    warn: (...args) => console.warn(prefix, ...clean(args)),
    error: (...args) => console.error(prefix, ...clean(args)),
  };
}
