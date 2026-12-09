import {
  STATUS_HARD_STALE_AFTER_SECONDS,
  type DisplayState,
  type PublicEcosystemProduct,
} from '@bike4mind/common/status';

const MAX_LABEL_CHARS = 40;
const HEIGHT = 20;
const PADDING = 6;

const MESSAGE: Record<DisplayState, string> = {
  operational: 'operational',
  degraded: 'degraded',
  partial_outage: 'partial outage',
  major_outage: 'major outage',
  unknown: 'unknown',
};

const COLOR: Record<DisplayState, string> = {
  operational: '#2e7d32',
  degraded: '#b58900',
  partial_outage: '#d9480f',
  major_outage: '#c62828',
  unknown: '#6e7681',
};

// Approximate Verdana 11px advance widths; a badge only needs to be close, never exact.
function charWidth(char: string): number {
  if (char === ' ') return 3.5;
  if ("ijlI|!.,:;'`".includes(char)) return 3.5;
  if ('fjrt()[]{}'.includes(char)) return 4.5;
  if ('mwMW'.includes(char)) return 10.5;
  if (char >= 'A' && char <= 'Z') return 7.5;
  return 6.8;
}

const textWidth = (text: string) => Math.ceil([...text].reduce((sum, char) => sum + charWidth(char), 0));

const escapeXml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const capLabel = (label: string) => {
  const chars = [...label.trim()];
  return chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS - 3).join('')}...` : chars.join('');
};

/** A flat two-part status badge. Every text value is XML-escaped, and the SVG carries no script or link. */
export function renderStatusBadge(input: { label: string; state: DisplayState }): string {
  const label = capLabel(input.label) || 'status';
  const message = MESSAGE[input.state];
  const labelWidth = textWidth(label) + PADDING * 2;
  const messageWidth = textWidth(message) + PADDING * 2;
  const width = labelWidth + messageWidth;
  const title = escapeXml(`${label}: ${message}`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" role="img" aria-label="${title}">`,
    `<title>${title}</title>`,
    `<rect width="${labelWidth}" height="${HEIGHT}" fill="#555"/>`,
    `<rect x="${labelWidth}" width="${messageWidth}" height="${HEIGHT}" fill="${COLOR[input.state]}"/>`,
    '<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">',
    `<text x="${labelWidth / 2}" y="14">${escapeXml(label)}</text>`,
    `<text x="${labelWidth + messageWidth / 2}" y="14">${escapeXml(message)}</text>`,
    '</g></svg>',
  ].join('');
}

/** The badge a reader sees once no fresh product file exists. */
export const renderUnknownBadge = (): string => renderStatusBadge({ label: 'status', state: 'unknown' });

/** The product's state, or unknown once its file is older than its hard-stale threshold (inclusive is fresh). */
export function badgeStateFor(file: PublicEcosystemProduct, nowMs: number): DisplayState {
  const ageSeconds = (nowMs - Date.parse(file.generatedAt)) / 1000;
  const hardStaleAfter = file.hardStaleAfterSeconds ?? STATUS_HARD_STALE_AFTER_SECONDS;
  if (!Number.isFinite(ageSeconds) || ageSeconds > hardStaleAfter) return 'unknown';
  return file.product.state;
}
