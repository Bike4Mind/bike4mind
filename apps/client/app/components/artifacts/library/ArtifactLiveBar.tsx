import React from 'react';
import { Box, Button, Sheet, Typography } from '@mui/joy';
import { useTheme } from '@mui/joy/styles';
import LinkIcon from '@mui/icons-material/Link';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import {
  LIGHT_WARNING_TEXT,
  PUBLISH_ACCESS_META,
  getPublishAccess,
} from '@client/app/components/common/PublishAccessBadge';
import type { PublishVisibility } from '@bike4mind/common';

export type ArtifactLiveBarProps = {
  /** Absolute URL of the live page. */
  url: string;
  visibility: PublishVisibility;
  gateKind?: 'passphrase' | 'domain';
  onCopy: () => void;
  onOpen: () => void;
};

/** The live link under the detail header, tinted with the access badge's colour. Shown only when live. */
export function ArtifactLiveBar({ url, visibility, gateKind, onCopy, onOpen }: ArtifactLiveBarProps) {
  const mode = useTheme().palette.mode;
  const { color } = PUBLISH_ACCESS_META[getPublishAccess({ visibility, gateKind })];
  const lightWarning = color === 'warning' && mode === 'light';

  return (
    <Sheet
      variant="soft"
      color={color}
      data-testid="artifact-live-bar"
      sx={{
        borderRadius: 'md',
        px: 1.5,
        py: 1,
        display: 'flex',
        alignItems: 'center',
        flexWrap: { xs: 'wrap', sm: 'nowrap' },
        columnGap: 1.5,
        rowGap: 0.75,
        minWidth: 0,
      }}
    >
      <Typography
        level="title-sm"
        sx={{ flex: 'none', ...(lightWarning ? { color: LIGHT_WARNING_TEXT } : { color: 'inherit' }) }}
      >
        Live
      </Typography>
      <Typography
        level="body-sm"
        title={url}
        sx={{
          fontFamily: 'code',
          flex: { xs: '1 1 100%', sm: 1 },
          order: { xs: 3, sm: 0 },
          minWidth: 0,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          color: 'text.primary',
        }}
        data-testid="artifact-live-url"
      >
        {url}
      </Typography>
      <Box sx={{ display: 'flex', gap: 0.75, ml: 'auto', flex: 'none' }}>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          startDecorator={<LinkIcon />}
          onClick={onCopy}
          data-testid="artifact-live-copy-btn"
          sx={{ bgcolor: 'background.surface' }}
        >
          Copy link
        </Button>
        <Button
          size="sm"
          variant="outlined"
          color="neutral"
          startDecorator={<OpenInNewIcon />}
          onClick={onOpen}
          data-testid="artifact-live-open-btn"
          sx={{ bgcolor: 'background.surface' }}
        >
          Open
        </Button>
      </Box>
    </Sheet>
  );
}

export default ArtifactLiveBar;
