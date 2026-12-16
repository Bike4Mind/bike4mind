import React from 'react';
import { Link as RouterLink } from '@tanstack/react-router';
import type { ArtifactListItem } from '@bike4mind/common';
import { ArtifactSourceLine } from './ArtifactSourceLine';
import { PageSourceLine, pageLiveHref } from './ArtifactPageRow';

/**
 * Where the row's title goes: an artifact's detail page, or (a reply or file has no detail page)
 * the live page in a new tab.
 */
export function rowTitleLinkProps(item: ArtifactListItem) {
  return item.rowKind === 'page'
    ? { component: 'a' as const, href: pageLiveHref(item), target: '_blank', rel: 'noopener noreferrer' }
    : { component: RouterLink, to: `/artifacts/${item.id}` };
}

/** The line under the title: the notebook, project or kind of page it came from. */
export function RowSourceLine({ item }: { item: ArtifactListItem }) {
  return item.rowKind === 'page' ? <PageSourceLine row={item} /> : <ArtifactSourceLine artifact={item} />;
}
