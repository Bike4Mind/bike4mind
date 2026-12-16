import React from 'react';
import type { ArtifactListItem } from '@bike4mind/common';
import { ArtifactThumbnail } from '@client/app/components/common/ArtifactThumbnail';
import { PageThumbnail } from './ArtifactPageRow';

/** The row's rendered screenshot, when it has one. Replies and files show their glyph instead. */
export function rowThumbnailUrl(item: ArtifactListItem): string | null {
  if (item.rowKind === 'page') {
    return item.page.source.kind === 'bundle' ? (item.page.thumbnailUrl ?? item.live.thumbnailUrl ?? null) : null;
  }
  return item.live?.thumbnailUrl ?? null;
}

/** The row's preview at any size: screenshot, generated cover, or a reply/file glyph. */
export function RowPreview({
  item,
  size,
  glyphSize,
}: {
  item: ArtifactListItem;
  size: number | 'fill';
  glyphSize?: number;
}) {
  if (item.rowKind === 'page') return <PageThumbnail row={item} size={size} glyphSize={glyphSize} />;
  return (
    <ArtifactThumbnail
      publicId={item.live?.publicId ?? item.id}
      title={item.title}
      thumbnailUrl={item.live?.thumbnailUrl ?? undefined}
      size={size}
      letterSize={glyphSize}
    />
  );
}
