import { findCitationMarkers } from '@bike4mind/common';
import { CODE_SPAN } from './webCitations';
import type { TurnSource } from './webSearch';

/** Markers that render as chips: not a link label `[1](url)` or a reference definition `[1]: url`. */
export function findChipMarkers(value: string): ReturnType<typeof findCitationMarkers> {
  return findCitationMarkers(value).filter(marker => {
    const next = value[marker.start + marker.text.length];
    return next !== '(' && next !== ':';
  });
}

/** The sources a reply's text cites, in number order. Markers in code do not count. */
export function citedSources(text: string, sources: readonly TurnSource[]): TurnSource[] {
  if (sources.length === 0) return [];
  const cited = new Set<number>();
  for (const prose of text.split(CODE_SPAN)) {
    for (const marker of findChipMarkers(prose)) {
      for (const number of marker.numbers) cited.add(number.value);
    }
  }
  return sources.filter(source => cited.has(source.n));
}

/** `text` with a trailing Sources block when it cites anything; Copy and Export reply both use it. */
export function withSourcesBlock(text: string, sources: readonly TurnSource[]): string {
  const cited = citedSources(text, sources);
  if (cited.length === 0) return text;
  return `${text}\n\nSources:\n${cited.map(source => `[${source.n}] ${source.title} - ${source.url}`).join('\n')}`;
}
