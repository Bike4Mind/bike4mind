import { createHash } from 'node:crypto';
import type { ProductBrandFrontmatter } from '@bike4mind/common';
import type { MarketingCommandSet } from '@shared/marketing';

/**
 * The exact commands a run of this product may execute: the brand's run and seed commands, the URL
 * its browser opens, plus the toolchain lines.
 */
export function commandSetFor(brand: ProductBrandFrontmatter, toolchain: string[]): MarketingCommandSet {
  return {
    ...(brand.run.install === undefined ? {} : { install: brand.run.install }),
    start: brand.run.start,
    url: brand.run.url,
    seed: brand.seed.command,
    toolchain: [...toolchain],
  };
}

// Object keys sorted at every level and undefined members dropped; array order is kept, it is part of the set.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const members = Object.entries(value)
      .filter(([, member]) => member !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonicalJson(member)}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The one-time approval fingerprint: any change to any command changes it. */
export function commandSetHash(set: MarketingCommandSet): string {
  return createHash('sha256').update(canonicalJson(set)).digest('hex');
}
