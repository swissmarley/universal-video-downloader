import type { QualityPreference, Settings } from './types';

export const SETTINGS_KEY = 'settings';

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  preferredQuality: 'highest',
  askWhereToSave: false,
  includeResolutionInFilename: true,
  watchForChanges: true,
  preferCompatibleCodecs: false,
  debugLogging: false,
});

const QUALITIES: readonly QualityPreference[] = ['highest', '1080', '720', '480', 'lowest'];

/**
 * Validates a (possibly partial, possibly hostile) settings object and fills in defaults.
 * Unknown keys are dropped; wrongly typed values fall back to the default.
 */
export function sanitizeSettings(input: unknown, base: Settings = DEFAULT_SETTINGS): Settings {
  const source = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const bool = (key: keyof Settings): boolean => (typeof source[key] === 'boolean' ? (source[key] as boolean) : (base[key] as boolean));
  const quality = QUALITIES.includes(source.preferredQuality as QualityPreference)
    ? (source.preferredQuality as QualityPreference)
    : base.preferredQuality;
  return {
    preferredQuality: quality,
    askWhereToSave: bool('askWhereToSave'),
    includeResolutionInFilename: bool('includeResolutionInFilename'),
    watchForChanges: bool('watchForChanges'),
    preferCompatibleCodecs: bool('preferCompatibleCodecs'),
    debugLogging: bool('debugLogging'),
  };
}

/** Minimal async key/value surface of chrome.storage areas, so stores can be faked in tests. */
export interface KeyValueArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string | string[]): Promise<void>;
}

export async function loadSettings(area: KeyValueArea): Promise<Settings> {
  try {
    const stored = await area.get(SETTINGS_KEY);
    return sanitizeSettings(stored[SETTINGS_KEY]);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(area: KeyValueArea, patch: unknown): Promise<Settings> {
  const current = await loadSettings(area);
  const next = sanitizeSettings(patch, current);
  await area.set({ [SETTINGS_KEY]: next });
  return next;
}
