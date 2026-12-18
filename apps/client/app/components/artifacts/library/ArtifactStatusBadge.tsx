import React from 'react';
import { Box, Tooltip, Typography, type ColorPaletteProp } from '@mui/joy';
import { keyframes } from '@mui/system';
import type { ArtifactLiveState } from '@bike4mind/common';
import {
  PUBLISH_ACCESS_META,
  getPublishAccess,
  type PublishAccess,
} from '@client/app/components/common/PublishAccessBadge';

/** Dot colours shared with Desktop: Public success, gated warning, Team/Project primary, Private neutral. */
const ACCESS_DOT_COLOR: Record<PublishAccess, ColorPaletteProp> = {
  public: 'success',
  passphrase: 'warning',
  domain: 'warning',
  organization: 'primary',
  project: 'primary',
  private: 'neutral',
};

const pulse = keyframes`
  0% { transform: scale(0.4); opacity: 0.5; }
  100% { transform: scale(1.4); opacity: 0; }
`;

/** A small status dot. `color: null` is the hollow, muted dot of a page that is not published. */
export function StatusDot({ color, pulsing = false }: { color: ColorPaletteProp | null; pulsing?: boolean }) {
  return (
    <Box
      component="span"
      aria-hidden
      data-pulsing={pulsing || undefined}
      sx={{
        position: 'relative',
        display: 'inline-block',
        flex: 'none',
        width: 8,
        height: 8,
        borderRadius: '50%',
        ...(color
          ? { bgcolor: `${color}.500` }
          : { border: '1.5px solid', borderColor: 'text.tertiary', bgcolor: 'transparent' }),
        ...(pulsing && color
          ? {
              '&::after': {
                content: '""',
                position: 'absolute',
                inset: '-4px',
                borderRadius: '50%',
                bgcolor: `${color}.500`,
                animation: `${pulse} 2s ease-in-out infinite`,
              },
              '@media (prefers-reduced-motion: reduce)': { '&::after': { display: 'none' } },
            }
          : {}),
      }}
    />
  );
}

/** The pulsing green dot that marks a live page. */
export const LiveDot = () => <StatusDot color="success" pulsing />;

/** The badge laid over a preview: pulsing `Live`, or a muted `Not published`. */
export function PreviewBadge({
  live,
  children,
  'data-testid': testId,
}: {
  live: boolean;
  children?: React.ReactNode;
  'data-testid'?: string;
}) {
  return (
    <Box
      component="span"
      data-testid={testId}
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.75,
        px: 1,
        py: 0.25,
        borderRadius: 'xl',
        bgcolor: 'background.surface',
        border: '1px solid',
        borderColor: 'divider',
        boxShadow: 'sm',
        fontSize: 'xs',
        fontWeight: 'lg',
        color: live ? 'text.primary' : 'text.tertiary',
        whiteSpace: 'nowrap',
      }}
    >
      {children ?? (
        <>
          {live ? <LiveDot /> : <StatusDot color={null} />}
          {live ? 'Live' : 'Not published'}
        </>
      )}
    </Box>
  );
}

/**
 * Who can open the live page, as a coloured dot and a word, or "Not published". Further live pages
 * of the same artifact read as `+N`. Same rule on the list, the grid, the peek and the detail header.
 */
export function ArtifactStatusBadge({
  live,
  level = 'body-sm',
  'data-testid': testId,
}: {
  level?: 'body-sm' | 'body-xs';
  live: (Pick<ArtifactLiveState, 'visibility' | 'gateKind'> & { liveCount?: number }) | null;
  'data-testid'?: string;
}) {
  if (!live) {
    return (
      <Typography
        level={level}
        textColor="text.tertiary"
        startDecorator={<StatusDot color={null} />}
        data-testid={testId}
        data-access="none"
        noWrap
      >
        Not published
      </Typography>
    );
  }
  const access = getPublishAccess({ visibility: live.visibility, gateKind: live.gateKind ?? undefined });
  const { label, description } = PUBLISH_ACCESS_META[access];
  const more = Math.max(0, (live.liveCount ?? 1) - 1);
  return (
    <Tooltip title={description} size="sm" describeChild>
      <Typography
        level={level}
        textColor="text.secondary"
        startDecorator={<StatusDot color={ACCESS_DOT_COLOR[access]} />}
        data-testid={testId}
        data-access={access}
        noWrap
      >
        {label}
        {more > 0 && (
          <Typography component="span" textColor="text.tertiary" sx={{ whiteSpace: 'pre' }}>
            {` +${more}`}
          </Typography>
        )}
      </Typography>
    </Tooltip>
  );
}

export default ArtifactStatusBadge;
