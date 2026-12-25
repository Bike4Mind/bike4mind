import type { RefObject } from 'react';
import type { ChatArtifactSummary } from '@shared/chat';
import type { ArtifactMenuHandlers } from './ArtifactMenu';
import type { ArtifactActions, ArtifactTarget } from './useArtifactActions';
import type { CardBody } from './useArtifactsFeed';

/** What every row and card of the place is handed. Callbacks are stable, so memoized items skip re-renders. */
export interface ArtifactItemProps {
  summary: ChatArtifactSummary;
  selected: boolean;
  mode: 'light' | 'dark';
  actions: ArtifactActions;
  body: CardBody | undefined;
  onNear: (id: string, near: boolean) => void;
  scroller: RefObject<HTMLDivElement | null>;
  onSelect: (summary: ChatArtifactSummary) => void;
  onExpand: (summary: ChatArtifactSummary) => void;
  onOpenInChat: (summary: ChatArtifactSummary) => void;
  /** Opens the pane on this artifact with its Publish (or Share) form showing. */
  onPublish: (summary: ChatArtifactSummary) => void;
  /** Opens the live page's settings on the web; absent when there is no web app to open. */
  onPageSettings?: (summary: ChatArtifactSummary) => void;
  /** Goes to where the artifact stands in the Town; absent while the Town is not offered. */
  onShowInTown?: (summary: ChatArtifactSummary) => void;
}

export function menuHandlers(
  summary: ChatArtifactSummary,
  target: ArtifactTarget,
  {
    actions,
    onSelect,
    onOpenInChat,
    onPublish,
    onPageSettings,
    onShowInTown,
  }: Pick<ArtifactItemProps, 'actions' | 'onSelect' | 'onOpenInChat' | 'onPublish' | 'onPageSettings' | 'onShowInTown'>
): ArtifactMenuHandlers {
  return {
    open: () => onSelect(summary),
    openInChat: () => onOpenInChat(summary),
    copyLiveLink: () => actions.copyLiveLink(target),
    openLivePage: () => actions.openLivePage(target),
    publishOrManage: () => onPublish(summary),
    ...(onShowInTown ? { showInTown: () => onShowInTown(summary) } : {}),
    ...(onPageSettings ? { pageSettings: () => onPageSettings(summary) } : {}),
    rename: () => actions.requestRename(target),
    download: () => actions.download(target),
    unpublish: () => actions.requestUnpublish(target),
    delete: () => actions.requestDelete(target),
  };
}
