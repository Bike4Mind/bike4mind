import React, { useEffect, useState } from 'react';
import { Box, CircularProgress, Divider } from '@mui/joy';
import { ShareActions } from './ShareActions';
import { AccessGateEditor } from './AccessGateEditor';
import { EmbedAllowlistEditor } from './EmbedAllowlistEditor';
import { DiscoverableToggle } from './DiscoverableToggle';
import { ExploreListingToggle } from './ExploreListingToggle';
import { useUser } from '@client/app/contexts/UserContext';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';
import { getPublishedManageState, type PublishAccessGateRead } from '@client/app/utils/publishApi';

export interface ManageSharingPanelProps {
  publicId: string;
  title: string;
  /** Absolute canonical share URL (origin + /p path). */
  shareUrl: string;
  /** Current visibility from the row - reactive, so the panel reflects row changes. */
  visibility: string;
  /** Called after a gate change lands, so the row's access badge can follow it. */
  onGateChange?: (gate: PublishAccessGateRead) => void;
}

/**
 * Per-artifact sharing manager: social share row + access gate + search and Explore listing + embed allowlist,
 * all editable without re-publishing. Mounted (lazily) inside a Live Artifacts row.
 * Seeds the gate + embed list from the live record on mount; the gate and
 * visibility together decide whether the embed editor is offered (open-public only).
 */
export function ManageSharingPanel({ publicId, title, shareUrl, visibility, onGateChange }: ManageSharingPanelProps) {
  const [loading, setLoading] = useState(true);
  const [gate, setGate] = useState<PublishAccessGateRead>(null);
  const [initialOrigins, setInitialOrigins] = useState<string[]>([]);
  const [initialDiscoverable, setInitialDiscoverable] = useState(false);
  const [listedInExplore, setListedInExplore] = useState(false);
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const currentUserId = useUser(s => s.currentUser?.id);
  const { available: exploreAvailable } = useExploreEnabled();

  useEffect(() => {
    let active = true;
    setLoading(true);
    void getPublishedManageState(publicId)
      .then(state => {
        if (!active) return;
        setGate(state.accessGate);
        setInitialOrigins(state.embedOrigins);
        setInitialDiscoverable(state.discoverable);
        setListedInExplore(state.listedInExplore);
        setOwnerId(state.ownerId);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [publicId]);

  const isOpenPublic = visibility === 'public' && gate === null;
  // The row's visibility changes only after its write lands, which is when the server clears the listing.
  const [seenVisibility, setSeenVisibility] = useState(visibility);
  if (visibility !== seenVisibility) {
    setSeenVisibility(visibility);
    if (visibility !== 'public') setListedInExplore(false);
  }

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 2 }} data-testid="manage-sharing-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }} data-testid="manage-sharing-panel">
      <ShareActions title={title} url={shareUrl} />
      <Divider />
      <AccessGateEditor
        publicId={publicId}
        visibility={visibility}
        initialGate={gate}
        onGateChange={next => {
          setGate(next);
          // A gate that lands clears the listing on the server.
          if (next !== null) setListedInExplore(false);
          onGateChange?.(next);
        }}
      />
      {isOpenPublic && <Divider />}
      <DiscoverableToggle
        publicId={publicId}
        initialDiscoverable={initialDiscoverable}
        isOpenPublic={isOpenPublic}
        testIdPrefix="manage-discoverable"
      />
      {exploreAvailable && <Divider />}
      <ExploreListingToggle
        publicId={publicId}
        listed={listedInExplore}
        onListedChange={setListedInExplore}
        eligible={isOpenPublic}
        isOwner={!!currentUserId && ownerId === String(currentUserId)}
        testIdPrefix="manage-explore-listing"
      />
      {isOpenPublic && <Divider />}
      <EmbedAllowlistEditor
        publicId={publicId}
        shareUrl={shareUrl}
        title={title}
        isOpenPublic={isOpenPublic}
        initialOrigins={initialOrigins}
        testIdPrefix="manage-embed"
      />
    </Box>
  );
}

export default ManageSharingPanel;
