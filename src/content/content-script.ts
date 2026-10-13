/**
 * Content script entry point. Injected on demand (never declared for all sites) into the
 * frames of the tab the user asked to scan. It runs in the extension's isolated world:
 * it shares the page's DOM but not its JavaScript, and it never patches page objects.
 */
import { installFrameCoordinator } from './frame-coordinator';

declare global {
  // eslint-disable-next-line no-var
  var __uvdContentScriptInstalled: boolean | undefined;
}

// Rescanning re-injects this file into the same isolated world; install only once so
// listeners and observers are never duplicated.
if (!globalThis.__uvdContentScriptInstalled) {
  globalThis.__uvdContentScriptInstalled = true;
  installFrameCoordinator();
}
