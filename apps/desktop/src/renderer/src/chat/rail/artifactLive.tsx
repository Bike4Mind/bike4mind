import type { ReactNode } from 'react';
import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import type { ColorPaletteProp } from '@mui/joy/styles';
import { keyframes } from '@mui/system';
import type { ChatArtifactAccessLevel, ChatArtifactLive, ChatArtifactLiveStatus } from '@shared/chat';
import { FolderIcon, GlobeIcon, KeyIcon, LockIcon, ShieldIcon, UsersIcon } from '../icons';

/**
 * Who can open a live page, in the words the web library uses (its `PublishAccessBadge`), so the
 * two surfaces name an artifact's reach the same way. `color` is the access dot's: Public success,
 * Passphrase (and Domain) warning, Team and Project primary, Private neutral, as on web.
 */
export const ACCESS_META: Record<ChatArtifactAccessLevel, { label: string; color: ColorPaletteProp; icon: ReactNode }> =
  {
    public: { label: 'Public', color: 'success', icon: <GlobeIcon /> },
    passphrase: { label: 'Passphrase', color: 'warning', icon: <KeyIcon /> },
    domain: { label: 'Domain', color: 'warning', icon: <ShieldIcon /> },
    organization: { label: 'Team', color: 'primary', icon: <UsersIcon /> },
    project: { label: 'Project', color: 'primary', icon: <FolderIcon /> },
    private: { label: 'Private', color: 'neutral', icon: <LockIcon /> },
  };

/**
 * The Access rows the filter offers. Domain and project pages count as Live but get no row of
 * their own, as on web.
 */
export const ACCESS_FILTERS: readonly ChatArtifactAccessLevel[] = ['public', 'passphrase', 'organization', 'private'];

/** The status segments, in the toolbar's order. */
export const STATUS_FILTERS: readonly { value: ChatArtifactLiveStatus | 'all'; label: string }[] = [
  { value: 'live', label: 'Live' },
  { value: 'all', label: 'All' },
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

/** Who can open the live page, as one sentence. */
export function accessHelp(access: ChatArtifactAccessLevel): string {
  return HELP[access];
}

const pulse = keyframes({
  '0%': { transform: 'scale(0.4)', opacity: 0.5 },
  '100%': { transform: 'scale(1.4)', opacity: 0 },
});

/**
 * A status dot: the access colour for a live page, hollow and muted for one not published.
 * `pulsing` adds the live ring (2s, off under reduced motion).
 */
export function StatusDot({
  access,
  pulsing = false,
  size = 7,
}: {
  /** Null is "not published". */
  access: ChatArtifactAccessLevel | null;
  pulsing?: boolean;
  size?: number;
}) {
  const color = access ? ACCESS_META[access].color : null;
  return (
    <Box
      component="span"
      aria-hidden="true"
      data-testid="artifacts-place-status-dot"
      sx={{
        position: 'relative',
        display: 'inline-block',
        flexShrink: 0,
        width: size,
        height: size,
        borderRadius: '50%',
        ...(color
          ? { bgcolor: `${color}.400` }
          : { border: '1.5px solid', borderColor: 'neutral.outlinedBorder', bgcolor: 'transparent' }),
        ...(pulsing && color
          ? {
              '&::after': {
                content: '""',
                position: 'absolute',
                inset: -4,
                borderRadius: '50%',
                bgcolor: `${color}.400`,
                opacity: 0.35,
                animation: `${pulse} 2s ease-in-out infinite`,
              },
              '@media (prefers-reduced-motion: reduce)': { '&::after': { animation: 'none', opacity: 0 } },
            }
          : {}),
      }}
    />
  );
}

/**
 * The quiet status cell: a dot and a word (`Public`, `Passphrase`, `Team`, `Not published`), with
 * `+N` when more live pages link back to the artifact. No filled pill.
 */
export function AccessStatus({
  live,
  testId = 'artifacts-place-status-badge',
  dense = false,
}: {
  live: Pick<ChatArtifactLive, 'access' | 'liveCount'> | null | undefined;
  testId?: string;
  /** A card footer: smaller, never cut short, and without the `+N` it has no room for. */
  dense?: boolean;
}) {
  const extra = live && !dense ? live.liveCount - 1 : 0;
  return (
    <Box
      component="span"
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.75,
        minWidth: 0,
        maxWidth: '100%',
        flexShrink: dense ? 0 : 1,
      }}
      data-testid={testId}
      data-access={live ? live.access : 'none'}
    >
      <StatusDot access={live ? live.access : null} />
      <Typography
        level={dense ? 'body-xs' : 'body-sm'}
        textColor={live ? 'text.secondary' : 'text.tertiary'}
        noWrap
        component="span"
      >
        {live ? ACCESS_META[live.access].label : 'Not published'}
      </Typography>
      {extra > 0 && (
        <Typography level="body-xs" textColor="text.tertiary" component="span" title={`${extra} more live pages`}>
          {`+${extra}`}
        </Typography>
      )}
    </Box>
  );
}

/**
 * The badge over a preview: a pulsing `Live`, or a muted `Not published`. On a translucent backing
 * from the theme so it reads over any thumbnail.
 */
export function LiveBadge({ live, testId = 'artifacts-place-live-badge' }: { live: boolean; testId?: string }) {
  return (
    <Box
      component="span"
      data-testid={testId}
      data-live={live ? 'true' : 'false'}
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.75,
        px: 1,
        py: 0.25,
        borderRadius: 'xl',
        fontSize: 'xs',
        fontWeight: 'md',
        lineHeight: 1.6,
        color: live ? 'text.primary' : 'text.secondary',
        bgcolor: 'background.surface',
        border: '1px solid',
        borderColor: 'divider',
        boxShadow: 'sm',
      }}
    >
      {live && <StatusDot access="public" pulsing size={6} />}
      {live ? 'Live' : 'Not published'}
    </Box>
  );
}
