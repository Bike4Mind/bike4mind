import type { ReactNode } from 'react';
import Chip from '@mui/joy/Chip';
import type { ColorPaletteProp } from '@mui/joy/styles';
import type { ChatArtifactAccessLevel, ChatArtifactLive, ChatArtifactLiveStatus } from '@shared/chat';
import { FolderIcon, GlobeIcon, KeyIcon, LockIcon, ShieldIcon, UsersIcon } from '../icons';

/**
 * Who can open a live page, in the words the web library uses (its `PublishAccessBadge`), so the
 * two surfaces name an artifact's reach the same way.
 */
export const ACCESS_META: Record<ChatArtifactAccessLevel, { label: string; color: ColorPaletteProp; icon: ReactNode }> =
  {
    public: { label: 'Public', color: 'success', icon: <GlobeIcon /> },
    passphrase: { label: 'Passphrase', color: 'warning', icon: <KeyIcon /> },
    domain: { label: 'Domain', color: 'warning', icon: <ShieldIcon /> },
    organization: { label: 'Team', color: 'neutral', icon: <UsersIcon /> },
    project: { label: 'Project', color: 'neutral', icon: <FolderIcon /> },
    private: { label: 'Private', color: 'neutral', icon: <LockIcon /> },
  };

/**
 * The Access rows the sidebar offers. Domain and project pages count as Live but get no row of
 * their own, as on web.
 */
export const ACCESS_FILTERS: readonly ChatArtifactAccessLevel[] = ['passphrase', 'public', 'organization', 'private'];

export const STATUS_FILTERS: readonly { value: ChatArtifactLiveStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'notPublished', label: 'Not published' },
];

const HELP: Record<ChatArtifactAccessLevel, string> = {
  public: 'Anyone on the internet can open this page',
  organization: 'Anyone in your organization can open this page',
  passphrase: 'Anyone with the passphrase can open this page',
  private: 'Only you can open this page',
  domain: 'Anyone with an allowed email domain can open this page',
  project: 'Members of the project can open this page',
};

/** The live-link bar's one line: who can open it, then the view count. */
export function liveHelpLine(live: Pick<ChatArtifactLive, 'access' | 'viewCount'>): string {
  const views = `${live.viewCount} ${live.viewCount === 1 ? 'view' : 'views'}`;
  return `${HELP[live.access]} \u00b7 ${views}`;
}

/** Who can open the live page, or "Not published". Same labels as the web library's status badge. */
export function ArtifactStatusBadge({
  live,
  testId = 'artifacts-place-status-badge',
}: {
  live: Pick<ChatArtifactLive, 'access'> | null | undefined;
  testId?: string;
}) {
  if (!live) {
    return (
      <Chip size="sm" variant="outlined" color="neutral" data-testid={testId} data-access="none">
        Not published
      </Chip>
    );
  }
  const { label, color, icon } = ACCESS_META[live.access];
  return (
    <Chip size="sm" variant="soft" color={color} startDecorator={icon} data-testid={testId} data-access={live.access}>
      {label}
    </Chip>
  );
}
