import React from 'react';
import { IconButton, Tooltip } from '@mui/joy';
import type { ArtifactListArtifactRow, ArtifactListItem } from '@bike4mind/common';
import LinkIcon from '@mui/icons-material/Link';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import PublishIcon from '@mui/icons-material/Publish';
import { ArtifactActionsMenu } from './ArtifactActionsMenu';
import { getArtifactSourceLink } from './ArtifactSourceLine';
import { ArtifactPageActionsMenu, pageActionTarget } from './ArtifactPageRow';
import { displayTitle, type ArtifactActions, type ArtifactActionTarget } from './useArtifactActions';

export function toActionTarget(artifact: ArtifactListArtifactRow): ArtifactActionTarget {
  return {
    id: artifact.id,
    title: artifact.title,
    type: artifact.type,
    versionCount: artifact.version ?? 1,
    live: artifact.live
      ? { url: artifact.live.url, viewCount: artifact.live.viewCount, liveCount: artifact.live.liveCount }
      : null,
  };
}

const targetOf = (item: ArtifactListItem) => (item.rowKind === 'page' ? pageActionTarget(item) : toActionTarget(item));

/** The row and card sit under one big link; these buttons must not also open it. */
const stopAndRun = (run: () => void) => (event: React.MouseEvent) => {
  event.preventDefault();
  event.stopPropagation();
  run();
};

/** `Copy link` and `Open` on a live row, `Publish` on one that is not published. */
export function RowQuickActions({ item, actions }: { item: ArtifactListItem; actions: ArtifactActions }) {
  const target = targetOf(item);
  const title = displayTitle(item.title);
  if (!target.live) {
    return (
      <Tooltip title="Publish" size="sm">
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={`Publish ${title}`}
          onClick={stopAndRun(() => void actions.publish(target))}
        >
          <PublishIcon />
        </IconButton>
      </Tooltip>
    );
  }
  return (
    <>
      <Tooltip title="Copy link" size="sm">
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={`Copy live link for ${title}`}
          onClick={stopAndRun(() => void actions.copyLiveLink(target))}
        >
          <LinkIcon />
        </IconButton>
      </Tooltip>
      <Tooltip title="Open" size="sm">
        <IconButton
          size="sm"
          variant="plain"
          color="neutral"
          aria-label={`Open live page for ${title}`}
          onClick={stopAndRun(() => actions.openLivePage(target))}
        >
          <OpenInNewIcon />
        </IconButton>
      </Tooltip>
    </>
  );
}

/** The `\u22ef` menu for an artifact row or a page row. */
export function RowMenu({ item, actions }: { item: ArtifactListItem; actions: ArtifactActions }) {
  if (item.rowKind === 'page') {
    return <ArtifactPageActionsMenu row={item} actions={actions} data-testid={`artifact-row-menu-${item.id}`} />;
  }
  return (
    <ArtifactActionsMenu
      target={toActionTarget(item)}
      actions={actions}
      sourceLink={getArtifactSourceLink(item)}
      placement="row"
      data-testid={`artifact-row-menu-${item.id}`}
    />
  );
}
