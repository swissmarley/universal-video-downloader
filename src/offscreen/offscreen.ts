/**
 * Offscreen document: runs stream assembly and file conversion jobs.
 *
 * It only has chrome.runtime (no storage, tabs or downloads), so each job arrives with
 * everything it needs and results go back to the service worker as messages. All network
 * access goes through the policy-enforcing fetch in media/safe-fetch.
 */
import { parseMpd } from '../media/dash-parser';
import { planDashDownload } from '../media/dash-processor';
import { planHlsDownload } from '../media/hls-processor';
import { validateMp4 } from '../media/isobmff';
import { convertFileToMp4, describeOutcome, remuxPlanToMp4, type ConversionSummary, type ConvertProgress } from '../media/mp4-converter';
import { createStrictFetch, fetchRange, fetchText, type FetchPolicy } from '../media/safe-fetch';
import { toUserError, UvdError } from '../shared/errors';
import { createLogger } from '../shared/logger';
import { parseOffscreenCommand, type OffscreenEvent, type OffscreenJob, type OffscreenStatus } from '../shared/messages';
import type { TaskProgress } from '../shared/types';
import { createOpfsSink, removeOutput, sweepOutputs, type OpfsSink } from './output-sink';

const log = createLogger('offscreen');

interface JobState {
  controller: AbortController;
  /** Set once the output is finished and waiting for the browser to save it. */
  blobUrl?: string;
}

const jobs = new Map<string, JobState>();
const PROGRESS_INTERVAL_MS = 250;

function send(event: OffscreenEvent): void {
  chrome.runtime.sendMessage(event).catch((error) => log.debug('could not reach the service worker', error));
}

function policyFor(job: OffscreenJob): FetchPolicy {
  return {
    pageUrl: job.pageUrl,
    credentials: job.credentials,
    timeoutMs: 30_000,
    // Without host access, a failed fetch most likely means the server sent no CORS headers.
    blameAccessOnNetworkError: job.credentials === 'omit',
  };
}

async function produce(job: OffscreenJob, sink: OpfsSink, signal: AbortSignal, report: (progress: TaskProgress) => void): Promise<{ summary: ConversionSummary; source: 'stream' | 'file' }> {
  const policy = policyFor(job);
  const fetchImpl = createStrictFetch(policy);
  const onProgress = (progress: ConvertProgress) =>
    report({ fraction: progress.fraction, bytesReceived: sink.bytesWritten(), stage: job.kind !== 'convert' ? 'Fetching and assembling segments' : job.reencode ? 'Re-encoding' : 'Repackaging' });
  const deps = { fetchImpl, writable: sink.writable, signal, onProgress };

  if (job.kind === 'convert') {
    report({ stage: 'Reading the source file' });
    return { summary: await convertFileToMp4(job.sourceUrl, deps, { reencode: job.reencode }), source: 'file' };
  }

  report({ stage: 'Reading the stream manifest' });
  if (job.kind === 'hls') {
    const plan = await planHlsDownload({
      manifestUrl: job.manifestUrl,
      variantIndex: job.variantIndex,
      pageUrl: job.pageUrl,
      preferredQuality: job.preferredQuality,
      fetchText: (url) => fetchText(url, policy, { signal }),
    });
    return { summary: await remuxPlanToMp4(plan, deps), source: 'stream' };
  }

  const { text, finalUrl } = await fetchText(job.manifestUrl, policy, { signal });
  const plan = await planDashDownload({
    manifest: parseMpd(text, finalUrl),
    videoId: job.videoId,
    audioId: job.audioId,
    pageUrl: job.pageUrl,
    preferredQuality: job.preferredQuality,
    fetchRange: async (url, range) => (await fetchRange(url, range, policy, { signal })).bytes,
  });
  return { summary: await remuxPlanToMp4(plan, deps), source: 'stream' };
}

async function runJob(job: OffscreenJob): Promise<void> {
  const state: JobState = { controller: new AbortController() };
  jobs.set(job.jobId, state);
  const { signal } = state.controller;

  let lastReport = 0;
  const report = (progress: TaskProgress) => {
    const now = Date.now();
    if (progress.fraction !== undefined && now - lastReport < PROGRESS_INTERVAL_MS) return;
    lastReport = now;
    send({ type: 'JOB_PROGRESS', jobId: job.jobId, progress });
  };

  let sink: OpfsSink | undefined;
  try {
    sink = await createOpfsSink(job.jobId);
    const { summary, source } = await produce(job, sink, signal, report);
    if (signal.aborted) throw new UvdError('CANCELLED');

    send({ type: 'JOB_PROGRESS', jobId: job.jobId, progress: { fraction: 1, stage: 'Checking the result' } });
    const file = await sink.finish();
    // A file is only offered for saving once it has been checked to be a real MP4.
    const result = await validateMp4(async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()), file.size, {
      video: summary.hasVideo,
      audio: summary.hasAudio,
    });
    if (!result.valid) throw new UvdError('OUTPUT_INVALID', { detail: result.reason });
    if (signal.aborted) throw new UvdError('CANCELLED');

    const audioOnly = summary.hasAudio && !summary.hasVideo;
    state.blobUrl = URL.createObjectURL(file.slice(0, file.size, audioOnly ? 'audio/mp4' : 'video/mp4'));
    send({
      type: 'JOB_READY',
      jobId: job.jobId,
      blobUrl: state.blobUrl,
      sizeBytes: file.size,
      outcome: describeOutcome(summary, source),
      warnings: Array.from(new Set(summary.warnings)).slice(0, 10),
      extension: audioOnly ? 'm4a' : 'mp4',
    });
  } catch (error) {
    jobs.delete(job.jobId);
    await sink?.discard();
    const userError = signal.aborted ? toUserError(new UvdError('CANCELLED')) : toUserError(error, 'CONVERSION_FAILED');
    log.debug('job failed', job.kind, userError.code, userError.detail);
    send({ type: 'JOB_FAILED', jobId: job.jobId, error: userError });
  }
}

async function release(jobId: string): Promise<void> {
  const state = jobs.get(jobId);
  jobs.delete(jobId);
  if (state?.blobUrl) URL.revokeObjectURL(state.blobUrl);
  state?.controller.abort();
  await removeOutput(jobId);
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  // Commands come from the extension's own privileged contexts, never from content scripts.
  if (sender.id !== chrome.runtime.id || sender.tab) return false;
  const command = parseOffscreenCommand(message);
  if (!command) return false;
  switch (command.type) {
    case 'OFFSCREEN_START':
      if (!jobs.has(command.job.jobId)) void runJob(command.job);
      sendResponse({ accepted: true });
      return false;
    case 'OFFSCREEN_CANCEL':
      jobs.get(command.jobId)?.controller.abort();
      sendResponse({ ok: true });
      return false;
    case 'OFFSCREEN_RELEASE':
      void release(command.jobId).then(() => sendResponse({ ok: true }));
      return true;
    case 'OFFSCREEN_STATUS':
      sendResponse({ activeJobIds: Array.from(jobs.keys()) } satisfies OffscreenStatus);
      return false;
  }
});

// Nothing is running when the document starts, so anything on disk is left over.
void sweepOutputs();
