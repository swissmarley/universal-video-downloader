/**
 * Per-frame coordinator. Each frame the extension may run in gets its own content script
 * instance; none of them can see into another origin's frame. The coordinator answers
 * scan requests from the service worker for its own document and, while watching,
 * reports later discoveries. The service worker aggregates the frames.
 */
import { parseContentCommand, type ContentCommand, type ContentEvent } from '../shared/messages';
import type { FrameScanResult } from '../shared/types';
import { createDomWatcher, type DomWatcher } from './dom-observer';
import { hasNewEntries, scanFrame, scanSignature } from './video-scanner';

export interface FrameCoordinatorDeps {
  scan: () => FrameScanResult;
  send: (event: ContentEvent) => Promise<unknown>;
  currentUrl: () => string;
  createWatcher: (onChange: () => void) => DomWatcher;
}

export class FrameCoordinator {
  private scanId: string | null = null;
  private watcher: DomWatcher | null = null;
  private signature = new Set<string>();
  private urlAtScan = '';

  constructor(private readonly deps: FrameCoordinatorDeps) {}

  /** Handles a command; returns the scan result for SCAN_FRAME. */
  handle(command: ContentCommand): FrameScanResult | { stopped: true } {
    if (command.type === 'STOP_WATCHING') {
      this.stopWatching();
      return { stopped: true };
    }
    // A new scan supersedes any previous one, including its watcher.
    this.stopWatching();
    this.scanId = command.scanId;
    this.urlAtScan = this.deps.currentUrl();
    const result = this.deps.scan();
    this.signature = scanSignature(result.candidates);
    if (command.watch) {
      this.watcher = this.deps.createWatcher(() => this.onDomChange());
    }
    return result;
  }

  stopWatching(): void {
    this.watcher?.stop();
    this.watcher = null;
  }

  private onDomChange(): void {
    if (!this.scanId) return;
    const url = this.deps.currentUrl();
    if (stripHash(url) !== stripHash(this.urlAtScan)) {
      // Single-page-app navigation: earlier results describe a different page.
      this.stopWatching();
      this.post({ type: 'PAGE_CHANGED', url });
      return;
    }
    const result = this.deps.scan();
    const next = scanSignature(result.candidates);
    if (!hasNewEntries(this.signature, next)) return;
    this.signature = next;
    this.post({ type: 'VIDEO_DISCOVERED', scanId: this.scanId, result });
  }

  private post(event: ContentEvent): void {
    // The extension may have been reloaded or disabled; then there is nobody to talk to.
    this.deps.send(event).catch(() => this.stopWatching());
  }
}

function stripHash(url: string): string {
  const index = url.indexOf('#');
  return index === -1 ? url : url.slice(0, index);
}

/** Wires a coordinator to the real document and extension messaging. */
export function installFrameCoordinator(): void {
  const coordinator = new FrameCoordinator({
    scan: () => scanFrame(),
    send: (event) => chrome.runtime.sendMessage(event),
    currentUrl: () => location.href,
    createWatcher: (onChange) => createDomWatcher(document, { onChange }),
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    // Only the extension itself may command the scanner.
    if (sender.id !== chrome.runtime.id) return false;
    const command = parseContentCommand(message);
    if (!command) return false;
    try {
      sendResponse(coordinator.handle(command));
    } catch (error) {
      sendResponse({ error: error instanceof Error ? error.message.slice(0, 200) : 'scan failed' });
    }
    return false;
  });

  // Stop observing as soon as the document is on its way out, and tell the background
  // that results for this tab no longer describe what the tab shows.
  window.addEventListener(
    'pagehide',
    () => {
      coordinator.stopWatching();
      if (window.top === window) {
        chrome.runtime.sendMessage({ type: 'PAGE_CHANGED', url: location.href, unloading: true } satisfies ContentEvent).catch(() => {});
      }
    },
    { once: true },
  );
}
