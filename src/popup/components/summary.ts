/**
 * The colour-bar summary: one segment per status, as wide as the share of sources that
 * have it. While a scan is running it shows all five hues with a sweep across them.
 */
import type { DiscoveredVideo, Downloadability } from '../../shared/types';
import { h } from './dom';
import { STATUS_LABEL, STATUS_ORDER, STATUS_SHORT } from './format';

export function countByStatus(videos: readonly DiscoveredVideo[]): Map<Downloadability, number> {
  const counts = new Map<Downloadability, number>();
  for (const video of videos) counts.set(video.downloadability, (counts.get(video.downloadability) ?? 0) + 1);
  return counts;
}

export function renderSummary(bar: HTMLElement, legend: HTMLElement, videos: readonly DiscoveredVideo[], scanning: boolean): void {
  const counts = countByStatus(videos);
  const present = STATUS_ORDER.filter((status) => (counts.get(status) ?? 0) > 0);
  // With nothing found yet, the scanning bar is the full test card.
  const shown = present.length > 0 ? present : scanning ? [...STATUS_ORDER] : [];

  bar.classList.toggle('is-scanning', scanning);
  bar.replaceChildren(
    ...shown.map((status) => {
      const segment = h('span', { class: 'summary__segment', dataset: { status } });
      segment.style.setProperty('--weight', String(counts.get(status) ?? 1));
      return segment;
    }),
  );
  const description = present.map((status) => `${counts.get(status)} ${STATUS_LABEL[status].toLowerCase()}`).join(', ');
  bar.setAttribute('aria-label', description ? `Scan results: ${description}` : scanning ? 'Scanning' : 'No results');

  legend.replaceChildren(
    ...present.map((status) =>
      // The space is real text, not just a visual gap, so it reads "2 ready" to assistive technology.
      h('li', { dataset: { status }, attrs: { title: STATUS_LABEL[status] } }, [h('span', { class: 'summary__count', text: String(counts.get(status)) }), ` ${STATUS_SHORT[status]}`]),
    ),
  );
}
