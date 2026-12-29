import React, { useEffect, useRef, useState } from 'react';
import { Box, CircularProgress, Divider } from '@mui/joy';
import type { ExploreAudience } from '@bike4mind/common';
import { ShareActions } from './ShareActions';
import { AccessGateEditor, type AccessGateChoice, type AccessGateEditorHandle } from './AccessGateEditor';
import { EmbedAllowlistEditor } from './EmbedAllowlistEditor';
import { DiscoverableToggle } from './DiscoverableToggle';
import { exploreListingBlocker } from './ExploreListingSteps';
import { ExploreListingToggle } from './ExploreListingToggle';
import { PersonalTeamShareToggle } from './PersonalTeamShareToggle';
import { useTeamOrg } from '@client/app/hooks/useTeamOrg';
import { useUser } from '@client/app/contexts/UserContext';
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
  /** Takes the user to the Visibility control, which the surrounding settings own. */
  onGoToVisibility?: () => void;
}

/**
 * Per-artifact sharing manager: social share row + access gate + search and Explore listing + embed allowlist,
 * all editable without re-publishing. Mounted (lazily) inside a Live Artifacts row.
 * Seeds the gate + embed list from the live record on mount; the gate and
 * visibility together decide whether the embed editor is offered (open-public only).
 */
export function ManageSharingPanel({
  publicId,
  title,
  shareUrl,
  visibility,
  onGateChange,
  onGoToVisibility,
}: ManageSharingPanelProps) {
  const [loading, setLoading] = useState(true);
  const [gate, setGate] = useState<PublishAccessGateRead>(null);
  /** The access choice picked in the editor, saved or not. Null until one is picked. */
  const [pickedAccess, setPickedAccess] = useState<AccessGateChoice | null>(null);
  const accessEditorRef = useRef<AccessGateEditorHandle>(null);
  const exploreSwitchRef = useRef<HTMLInputElement>(null);
  const [initialOrigins, setInitialOrigins] = useState<string[]>([]);
  const [initialDiscoverable, setInitialDiscoverable] = useState(false);
  const [scope, setScope] = useState<{ tier: string | null; scopeId: string | null }>({ tier: null, scopeId: null });
  const [listedForTeam, setListedForTeam] = useState(false);
  const [teamOrganizationId, setTeamOrganizationId] = useState<string | null>(null);
  const [listedInExplore, setListedInExplore] = useState(false);
  const [exploreAudience, setExploreAudience] = useState<ExploreAudience>('members');
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const currentUserId = useUser(s => s.currentUser?.id);
  const teamOrg = useTeamOrg();

  useEffect(() => {
    let active = true;
    setLoading(true);
    void getPublishedManageState(publicId)
      .then(state => {
        if (!active) return;
        setGate(state.accessGate);
        setPickedAccess(null);
        setInitialOrigins(state.embedOrigins);
        setInitialDiscoverable(state.discoverable);
        setListedInExplore(state.listedInExplore);
        setListedForTeam(state.listedForTeam);
        setTeamOrganizationId(state.teamOrganizationId);
        setScope({ tier: state.tier, scopeId: state.scopeId });
        setExploreAudience(state.exploreAudience);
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
  const isOwner = !!currentUserId && ownerId === String(currentUserId);
  const isTeamPage = scope.tier === 'organization' && visibility === 'organization';
  // The row's visibility changes only after its write lands, which is when the server clears the listing and
  // shows a page its owner just shared with the team (teamListingAfterChange).
  const [seenVisibility, setSeenVisibility] = useState(visibility);
  if (visibility !== seenVisibility) {
    setSeenVisibility(visibility);
    if (visibility !== 'public') setListedInExplore(false);
    setListedForTeam(isTeamPage && isOwner);
  }

  const goToBlocker = () => {
    if (visibility === 'public') accessEditorRef.current?.goToAccess();
    else onGoToVisibility?.();
  };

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
        ref={accessEditorRef}
        onPickedChange={setPickedAccess}
        focusAfterOpenRef={exploreSwitchRef}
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
      <Divider />
      <ExploreListingToggle
        publicId={publicId}
        listed={isTeamPage ? listedForTeam : listedInExplore}
        onListedChange={isTeamPage ? setListedForTeam : setListedInExplore}
        audience={exploreAudience}
        onAudienceChange={setExploreAudience}
        blocker={
          isTeamPage
            ? null
            : exploreListingBlocker({ visibility, gate: gate?.kind ?? null, picked: pickedAccess ?? undefined })
        }
        onGoToBlocker={goToBlocker}
        switchRef={exploreSwitchRef}
        team={isTeamPage ? { name: teamOrg && teamOrg.id === scope.scopeId ? teamOrg.name : undefined } : undefined}
        teamOffered={scope.tier === 'organization' && visibility === 'private'}
        isOwner={isOwner}
        testIdPrefix="manage-explore-listing"
      />
      {scope.tier === 'user' && (
        <PersonalTeamShareToggle
          publicId={publicId}
          listed={listedForTeam}
          onListedChange={next => {
            setListedForTeam(next);
            // The server records the team the owner is working in.
            if (next) setTeamOrganizationId(teamOrg?.id ?? null);
          }}
          visibility={visibility}
          onGoToBlocker={goToBlocker}
          gate={gate?.kind ?? null}
          teamOrganizationId={teamOrganizationId}
          isOwner={isOwner}
          testIdPrefix="manage-team-share"
        />
      )}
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
