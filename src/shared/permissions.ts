/**
 * Permission model.
 *
 * Required at install time (no host access, so no "read your data on all sites" warning):
 *   activeTab  – scan the tab the user explicitly invokes the extension on
 *   scripting  – inject the scanner into that tab
 *   downloads  – hand finished media to the browser's download manager
 *   storage    – settings and short-lived task/scan state
 *   webRequest – observe media response metadata; inert until host access exists
 *   offscreen  – a hidden document that assembles streams and owns blob URLs
 *
 * Optional, requested at runtime from a user gesture:
 *   host access to all sites – enables network observation for every tab, scanning of
 *   cross-origin iframes, and fetching stream segments from servers that do not send
 *   permissive CORS headers.
 */

export const ALL_SITES_ORIGINS = ['*://*/*'] as const;

interface PermissionsApi {
  contains(permissions: { origins?: string[] }): Promise<boolean>;
  request(permissions: { origins?: string[] }): Promise<boolean>;
  remove(permissions: { origins?: string[] }): Promise<boolean>;
}

function api(): PermissionsApi {
  return chrome.permissions as unknown as PermissionsApi;
}

export async function hasAllSitesAccess(permissions: PermissionsApi = api()): Promise<boolean> {
  try {
    return await permissions.contains({ origins: [...ALL_SITES_ORIGINS] });
  } catch {
    return false;
  }
}

/** Must be called synchronously from a user gesture (click handler) in an extension page. */
export async function requestAllSitesAccess(permissions: PermissionsApi = api()): Promise<boolean> {
  try {
    return await permissions.request({ origins: [...ALL_SITES_ORIGINS] });
  } catch {
    return false;
  }
}

export async function removeAllSitesAccess(permissions: PermissionsApi = api()): Promise<boolean> {
  try {
    return await permissions.remove({ origins: [...ALL_SITES_ORIGINS] });
  } catch {
    return false;
  }
}

/** Match pattern covering one origin, for permissions.contains(). */
export function originPattern(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol}//${url.hostname}/*`;
  } catch {
    return null;
  }
}

export async function hasAccessToUrl(rawUrl: string, permissions: PermissionsApi = api()): Promise<boolean> {
  const pattern = originPattern(rawUrl);
  if (!pattern) return false;
  try {
    return await permissions.contains({ origins: [pattern] });
  } catch {
    return false;
  }
}
