/**
 * Manages the offscreen document from the service worker.
 *
 * Stream assembly needs things a service worker does not have: a lifetime that is not cut
 * off after 30 idle seconds, `URL.createObjectURL`, and WebCodecs. The offscreen document
 * provides them. It is created on demand and closed again when it has nothing to do.
 */
import { createLogger } from '../shared/logger';
import type { OffscreenCommand, OffscreenJob, OffscreenStatus } from '../shared/messages';
import type { OffscreenPort } from './download-manager';

const log = createLogger('offscreen-client');

export const OFFSCREEN_PATH = 'offscreen/index.html';

interface OffscreenApi {
  createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
  closeDocument(): Promise<void>;
}

export interface OffscreenClientDeps {
  offscreen: OffscreenApi | undefined;
  getContexts(filter: { contextTypes: string[]; documentUrls?: string[] }): Promise<unknown[]>;
  getURL(path: string): string;
  sendMessage(message: OffscreenCommand): Promise<unknown>;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class OffscreenClient implements OffscreenPort {
  private creating: Promise<void> | null = null;

  constructor(private readonly deps: OffscreenClientDeps) {}

  private async exists(): Promise<boolean> {
    try {
      const contexts = await this.deps.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [this.deps.getURL(OFFSCREEN_PATH)] });
      return contexts.length > 0;
    } catch {
      return false;
    }
  }

  private async ensure(): Promise<void> {
    if (!this.deps.offscreen) throw new Error('The offscreen API is not available in this browser.');
    if (await this.exists()) return;
    // Only one document may exist; concurrent callers share the same creation.
    this.creating ??= this.deps.offscreen
      .createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS'],
        justification: 'Assemble segmented video streams into MP4 files and hand them to the download manager as blob URLs.',
      })
      .catch(async (error: unknown) => {
        // Lost a race with another creation: fine as long as the document is there.
        if (!(await this.exists())) throw error;
      })
      .finally(() => {
        this.creating = null;
      });
    await this.creating;
  }

  /** Sends a command, retrying briefly while the freshly created document finishes loading. */
  private async send(command: OffscreenCommand): Promise<unknown> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        return await this.deps.sendMessage(command);
      } catch (error) {
        lastError = error;
        await delay(100 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async start(job: OffscreenJob): Promise<void> {
    await this.ensure();
    await this.send({ target: 'offscreen', type: 'OFFSCREEN_START', job });
  }

  async cancel(jobId: string): Promise<void> {
    if (!(await this.exists())) return;
    await this.send({ target: 'offscreen', type: 'OFFSCREEN_CANCEL', jobId });
  }

  async release(jobId: string): Promise<void> {
    if (!(await this.exists())) return;
    await this.send({ target: 'offscreen', type: 'OFFSCREEN_RELEASE', jobId });
    await this.closeIfIdle();
  }

  async activeJobs(): Promise<string[] | null> {
    if (!(await this.exists())) return null;
    try {
      const status = (await this.send({ target: 'offscreen', type: 'OFFSCREEN_STATUS' })) as OffscreenStatus | undefined;
      return Array.isArray(status?.activeJobIds) ? status.activeJobIds.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return null;
    }
  }

  /** Closes the document once nothing is running and no output is waiting to be saved. */
  async closeIfIdle(): Promise<void> {
    const active = await this.activeJobs();
    if (active === null || active.length > 0) return;
    try {
      await this.deps.offscreen?.closeDocument();
    } catch (error) {
      log.debug('closing offscreen document failed', error);
    }
  }
}
