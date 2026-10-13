/**
 * One row in the results list. The row is created once and then patched in place, so
 * progress updates never reset the format picker, focus, or an open details panel.
 */
import type { AccessState, DiscoveredVideo, DownloadTask, FormatOption } from '../../shared/types';
import { hostnameOf } from '../../shared/url-utils';
import { h, setHidden, setText } from './dom';
import {
  detectedByLabel,
  displayAddress,
  fileLabel,
  formatBytes,
  formatDuration,
  formatResolution,
  hostLabel,
  isTaskActive,
  sourceLabel,
  STATUS_LABEL,
} from './format';
import { TaskView, type TaskHandlers } from './task-view';

export interface ItemHandlers extends TaskHandlers {
  onDownload(videoId: string, formatId: string): void;
  onGrantAccess(): void;
}

let uniqueId = 0;

export class VideoItemView {
  readonly element: HTMLLIElement;
  private readonly thumb = h('div', { class: 'item__thumb', attrs: { 'aria-hidden': 'true' } });
  private readonly title = h('h2', { class: 'item__title' });
  private readonly meta = h('p', { class: 'item__meta' });
  private readonly status = h('p', { class: 'item__status' });
  private readonly reason = h('p', { class: 'item__reason' });
  private readonly suggestion = h('p', { class: 'item__suggestion' });
  private readonly actions = h('div', { class: 'item__actions' });
  private readonly select: HTMLSelectElement;
  private readonly downloadButton: HTMLButtonElement;
  private readonly grantButton: HTMLButtonElement;
  private readonly formatNote = h('p', { class: 'item__format-note' });
  private readonly taskHost = h('div');
  private readonly details = h('details', { class: 'item__details' });
  private readonly facts = h('dl', { class: 'facts' });
  private readonly warnings = h('ul', { class: 'item__warnings' });
  private taskView: TaskView | null = null;
  private video: DiscoveredVideo;
  private videoSignature = '';
  private formatsSignature = '';
  private thumbUrl: string | undefined | null = null;
  /** The format the user picked, if they changed it from the default. */
  private chosenFormatId: string | undefined;

  constructor(
    video: DiscoveredVideo,
    private readonly handlers: ItemHandlers,
  ) {
    this.video = video;
    const selectId = `format-${++uniqueId}`;
    this.select = h('select', { class: 'item__format', attrs: { id: selectId } });
    this.select.addEventListener('change', () => {
      this.chosenFormatId = this.select.value;
      this.renderFormatNote();
    });
    this.downloadButton = h('button', { class: 'btn btn--primary', text: 'Download', attrs: { type: 'button' } });
    this.downloadButton.addEventListener('click', () => {
      const formatId = this.currentFormat()?.id;
      if (formatId) this.handlers.onDownload(this.video.id, formatId);
    });
    this.grantButton = h('button', { class: 'btn', text: 'Allow access to all sites', attrs: { type: 'button' } });
    this.grantButton.addEventListener('click', () => this.handlers.onGrantAccess());

    this.actions.append(h('label', { class: 'visually-hidden', text: 'Format', attrs: { for: selectId } }), this.select, this.downloadButton, this.grantButton);
    this.details.append(h('summary', { text: 'Details' }), this.facts, this.warnings);

    // Status and controls share a line when there is nothing to choose; with several
    // formats the picker and button drop to a full-width line of their own (CSS).
    const row = h('div', { class: 'item__row' }, [this.status, this.actions]);
    const body = h('div', { class: 'item__body' }, [
      this.title,
      this.meta,
      row,
      this.reason,
      this.suggestion,
      this.formatNote,
      this.taskHost,
      this.details,
    ]);
    this.element = h('li', { class: 'item' }, [this.thumb, body]);
  }

  private currentFormat(): FormatOption | undefined {
    const formats = this.video.formats;
    return formats.find((f) => f.id === this.chosenFormatId) ?? formats.find((f) => f.id === this.video.defaultFormatId) ?? formats[0];
  }

  update(video: DiscoveredVideo, task: DownloadTask | undefined, access: AccessState): void {
    this.video = video;
    const signature = JSON.stringify(video) + (access.allSites ? '1' : '0');
    if (signature !== this.videoSignature) {
      this.videoSignature = signature;
      this.renderVideo(video, access);
    }
    this.renderTask(task);
  }

  private renderVideo(video: DiscoveredVideo, access: AccessState): void {
    const isFrame = video.sourceType === 'frame';
    this.element.dataset.status = video.downloadability;
    this.element.dataset.videoId = video.id;
    this.element.dataset.sourceType = video.sourceType;
    this.element.classList.toggle('item--frame', isFrame);
    setHidden(this.thumb, isFrame);
    this.renderThumb(video.thumbnailUrl);

    setText(this.title, video.title);
    this.title.title = video.title;

    const metaParts = [hostLabel(video), fileLabel(video.sourceUrl), formatResolution(video), formatDuration(video.duration), sourceLabel(video), formatBytes(video.sizeBytes)].filter(
      Boolean,
    );
    this.meta.replaceChildren(...metaParts.map((part) => h('span', { text: part })));

    const flags = [video.isLive ? 'live' : '', video.isProtected ? 'protected' : ''].filter(Boolean);
    setText(this.status, flags.length > 0 ? `${STATUS_LABEL[video.downloadability]} (${flags.join(', ')})` : STATUS_LABEL[video.downloadability]);

    const showReason = video.downloadability !== 'direct' && !!video.reason && video.reason !== 'The stream manifest has not been inspected yet.';
    setText(this.reason, showReason ? video.reason! : '');
    setHidden(this.reason, !showReason);
    const showSuggestion = (video.downloadability === 'investigate' || video.downloadability === 'unsupported') && !!video.suggestion;
    setText(this.suggestion, showSuggestion ? video.suggestion! : '');
    setHidden(this.suggestion, !showSuggestion);

    // Formats. The picker is only rebuilt when the set of options actually changed.
    const formatsSignature = video.formats.map((f) => `${f.id}:${f.label}`).join('|');
    if (formatsSignature !== this.formatsSignature) {
      this.formatsSignature = formatsSignature;
      this.select.replaceChildren(...video.formats.map((format) => h('option', { text: format.label, attrs: { value: format.id } })));
      if (!video.formats.some((f) => f.id === this.chosenFormatId)) this.chosenFormatId = undefined;
    }
    const current = this.currentFormat();
    if (current) this.select.value = current.id;
    setHidden(this.select, video.formats.length < 2);
    this.element.classList.toggle('item--multi', video.formats.length >= 2);
    setHidden(this.downloadButton, video.formats.length === 0);
    setHidden(this.grantButton, !(isFrame && !access.allSites));
    this.renderFormatNote();

    // Diagnostics. Addresses are shown without query strings: those often carry access tokens.
    const facts: [string, string][] = [
      ['Status', STATUS_LABEL[video.downloadability]],
      ['Source', sourceLabel(video)],
      ['Address', displayAddress(video.sourceUrl)],
      ['Type', video.mimeType ?? ''],
      ['Size', formatBytes(video.sizeBytes)],
      ['Dimensions', video.width && video.height ? `${video.width} × ${video.height}` : ''],
      ['Found by', detectedByLabel(video.detectedBy)],
      ['Frame', video.frameUrl && hostnameOf(video.frameUrl) !== hostnameOf(video.pageUrl) ? hostnameOf(video.frameUrl) : ''],
      ['Checked', video.verified ? 'Confirmed as media' : 'Not confirmed'],
    ];
    this.facts.replaceChildren(...facts.filter(([, value]) => value !== '').flatMap(([name, value]) => [h('dt', { text: name }), h('dd', { text: value })]));
    this.warnings.replaceChildren(...video.warnings.map((warning) => h('li', { text: warning })));
    setHidden(this.warnings, video.warnings.length === 0);
  }

  private renderFormatNote(): void {
    const format = this.currentFormat();
    const note = format?.note ?? '';
    const single = this.video.formats.length === 1 && format ? `${format.label}. ` : '';
    setText(this.formatNote, format ? `${single}${note}` : '');
    setHidden(this.formatNote, !format);
    setText(this.downloadButton, format?.unverified ? 'Try download' : 'Download');
  }

  private renderThumb(url: string | undefined): void {
    if (url === this.thumbUrl) return;
    this.thumbUrl = url;
    const placeholder = () => this.thumb.replaceChildren(h('span', { class: 'item__thumb-placeholder' }));
    if (!url) {
      placeholder();
      return;
    }
    const image = h('img', { attrs: { alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' } });
    image.addEventListener('error', placeholder, { once: true });
    image.src = url;
    this.thumb.replaceChildren(image);
  }

  private renderTask(task: DownloadTask | undefined): void {
    const active = isTaskActive(task);
    // While a download runs, the row shows its progress instead of the download controls.
    setHidden(this.actions, active || (this.video.formats.length === 0 && this.grantButton.hidden === true));
    setHidden(this.formatNote, active || !this.currentFormat());
    if (!task) {
      if (this.taskView) {
        this.taskView.element.remove();
        this.taskView = null;
      }
      return;
    }
    if (!this.taskView) {
      this.taskView = new TaskView(this.handlers);
      this.taskHost.append(this.taskView.element);
    }
    this.taskView.update(task);
  }
}
