import { createElement } from 'react';
import { productBadgeUrl, productStatusPageUrl, type StatusDomainTarget } from './statusDomain';

export interface StatusBadgeProps extends StatusDomainTarget {
  /** Names the product in the image's alt text; defaults to the slug. */
  name?: string;
  /** Wraps the image in a link to the product's status page. Default true. */
  link?: boolean;
  className?: string;
}

/** Structurally a React element; declared here so the published types do not need @types/react installed. */
export interface StatusBadgeElement {
  type: string;
  props: unknown;
  key: string | null;
}

/** The product's live badge image from the hosted status site, linked to its status page. */
export function StatusBadge({
  product,
  statusPage,
  name,
  link = true,
  className,
}: StatusBadgeProps): StatusBadgeElement {
  const target = { product, statusPage };
  const image = createElement('img', {
    src: productBadgeUrl(target),
    alt: `${name ?? product} status`,
    decoding: 'async',
    className: link ? undefined : className,
  });
  if (!link) return image;
  return createElement('a', { href: productStatusPageUrl(target), className }, image);
}
