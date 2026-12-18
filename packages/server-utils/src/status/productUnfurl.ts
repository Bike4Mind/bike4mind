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

function dependsOnSentence(file: PublicEcosystemProduct, componentNames: ReadonlyMap<string, string>): string {
  const deps = file.product.dependsOn
    .map(slug => componentNames.get(slug))
    .filter((name): name is string => Boolean(name));
  return deps.length > 0 ? `Depends on: ${deps.join(', ')}` : '';
}

const sentencesOf = (sentences: string[]) => truncate(`${sentences.filter(Boolean).join('. ')}.`, MAX_DESCRIPTION_LEN);

/** The product's state (unknown once hard-stale) and its public dependencies, for a link preview. */
export function productUnfurlDescription(
  file: PublicEcosystemProduct,
  componentNames: ReadonlyMap<string, string>,
  nowMs: number
): string {
  return sentencesOf([STATE_LABEL[badgeStateFor(file, nowMs)], dependsOnSentence(file, componentNames)]);
}

/**
 * The description for a stub that outlives the tick it was written in (the hosted one is cached and kept
 * when publishing stops), so it names no state that could go stale.
 */
export function productUnfurlStaticDescription(
  file: PublicEcosystemProduct,
  componentNames: ReadonlyMap<string, string>
): string {
  return sentencesOf([`Live status of ${file.product.name}`, dependsOnSentence(file, componentNames)]);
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
    // The edge only adds its CSP header when the stub is fetched by its data path, not via the product page rewrite.
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`,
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
