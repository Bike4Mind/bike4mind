import type { DisplayState, PublicEcosystemProduct, PublicSummary } from '@bike4mind/common/status';
import { badgeStateFor } from './badge';

// Mirrors the state labels in packages/status-ui/src/components/StatePill.tsx.
const STATE_LABEL: Record<DisplayState, string> = {
  operational: 'Operational',
  degraded: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
  unknown: 'Unknown',
};

const MAX_DESCRIPTION_LEN = 200;

const truncate = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 3).trimEnd()}...`);

/** Component slug to display name, children included. */
export function componentNamesOf(summary: Pick<PublicSummary, 'components'>): Map<string, string> {
  return new Map(summary.components.flatMap(row => [row, ...row.children]).map(row => [row.slug, row.name] as const));
}

export const productUnfurlTitle = (file: PublicEcosystemProduct): string => `${file.product.name} status`;

/** The product's state (unknown once hard-stale) and its public dependencies, for a link preview. */
export function productUnfurlDescription(
  file: PublicEcosystemProduct,
  componentNames: ReadonlyMap<string, string>,
  nowMs: number
): string {
  const deps = file.product.dependsOn
    .map(slug => componentNames.get(slug))
    .filter((name): name is string => Boolean(name));
  const sentences = [STATE_LABEL[badgeStateFor(file, nowMs)], deps.length > 0 ? `Depends on: ${deps.join(', ')}` : ''];
  return truncate(`${sentences.filter(Boolean).join('. ')}.`, MAX_DESCRIPTION_LEN);
}

const escapeHtml = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * The static link-preview stub the status site's edge serves to chat unfurlers in place of the SPA
 * (productUnfurlTarget in b4m-core/common/src/status/productUnfurlEdge.ts). No script: a human who
 * opens it is sent on to the page.
 */
export function renderProductUnfurlHtml(input: {
  title: string;
  description: string;
  url: string;
  siteName: string;
}): string {
  const title = escapeHtml(input.title);
  const description = escapeHtml(input.description);
  const url = escapeHtml(input.url);
  const siteName = escapeHtml(input.siteName);
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${title}</title>`,
    `<meta name="description" content="${description}">`,
    '<meta property="og:type" content="website">',
    `<meta property="og:title" content="${title}">`,
    `<meta property="og:description" content="${description}">`,
    `<meta property="og:site_name" content="${siteName}">`,
    `<meta property="og:url" content="${url}">`,
    '<meta name="twitter:card" content="summary">',
    `<meta name="twitter:title" content="${title}">`,
    `<meta name="twitter:description" content="${description}">`,
    `<link rel="canonical" href="${url}">`,
    `<meta http-equiv="refresh" content="0; url=${url}">`,
    '</head>',
    `<body><a href="${url}">${title}</a></body>`,
    '</html>',
    '',
  ].join('\n');
}
