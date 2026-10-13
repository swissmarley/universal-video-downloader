/**
 * Disk-backed output for assembled media, using the Origin Private File System (OPFS).
 *
 * The remuxer writes position-addressed chunks straight to a file inside the extension's
 * private storage. When it is done, the resulting File is a handle to data on disk, not a
 * buffer in memory, so even multi-gigabyte results cost almost no RAM. A blob URL for
 * that File is what the browser's download manager finally copies to the user's
 * Downloads folder; afterwards the temporary file is deleted.
 */
import type { OutputChunk } from '../media/mp4-converter';

const DIRECTORY = 'uvd-output';

export interface OpfsSink {
  writable: WritableStream<OutputChunk>;
  /** Highest byte position written so far. */
  bytesWritten(): number;
  /** The finished file. Only valid after the writable has been closed. */
  finish(): Promise<File>;
  /** Aborts any pending write and deletes the temporary file. */
  discard(): Promise<void>;
}

async function directory(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIRECTORY, { create: true });
}

function fileNameFor(jobId: string): string {
  return `${jobId.replace(/[^A-Za-z0-9_-]/g, '_')}.bin`;
}

export async function createOpfsSink(jobId: string): Promise<OpfsSink> {
  const dir = await directory();
  const name = fileNameFor(jobId);
  const handle = await dir.getFileHandle(name, { create: true });
  const fsWritable = await handle.createWritable({ keepExistingData: false });
  let bytes = 0;
  let state: 'open' | 'closed' | 'aborted' = 'open';

  // Wrapping the file stream (rather than passing it to the muxer directly) keeps a
  // handle we can always abort, even while the muxer holds a lock on its writable.
  const writable = new WritableStream<OutputChunk>({
    async write(chunk) {
      await fsWritable.write({ type: 'write', position: chunk.position, data: chunk.data });
      bytes = Math.max(bytes, chunk.position + chunk.data.byteLength);
    },
    async close() {
      await fsWritable.close();
      state = 'closed';
    },
    async abort() {
      if (state === 'open') {
        state = 'aborted';
        await fsWritable.abort().catch(() => {});
      }
    },
  });

  return {
    writable,
    bytesWritten: () => bytes,
    async finish() {
      if (state !== 'closed') throw new Error('The output file was not completed.');
      return handle.getFile();
    },
    async discard() {
      if (state === 'open') {
        state = 'aborted';
        await fsWritable.abort().catch(() => {});
      }
      await dir.removeEntry(name).catch(() => {});
    },
  };
}

export async function removeOutput(jobId: string): Promise<void> {
  try {
    const dir = await directory();
    await dir.removeEntry(fileNameFor(jobId));
  } catch {
    // Already gone.
  }
}

/** Deletes temporary files left behind by an earlier session or a crash. */
export async function sweepOutputs(keepJobIds: ReadonlySet<string> = new Set()): Promise<void> {
  try {
    const dir = await directory();
    const keep = new Set(Array.from(keepJobIds, fileNameFor));
    const entries = (dir as unknown as { keys(): AsyncIterable<string> }).keys();
    for await (const name of entries) {
      if (!keep.has(name)) await dir.removeEntry(name).catch(() => {});
    }
  } catch {
    // Storage unavailable; nothing to clean.
  }
}
