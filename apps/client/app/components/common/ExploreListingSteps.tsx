import React from 'react';
import { Box, Chip } from '@mui/joy';
import { useTheme } from '@mui/joy/styles';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import DomainIcon from '@mui/icons-material/Domain';
import ExploreOutlinedIcon from '@mui/icons-material/ExploreOutlined';
import KeyIcon from '@mui/icons-material/Key';
import LockIcon from '@mui/icons-material/Lock';
import PendingIcon from '@mui/icons-material/Pending';
import { LIGHT_WARNING_TEXT } from './PublishAccessBadge';
import { removeGateLabel, type StoredGateKind } from './StoredGateClear';

/** The one setting that keeps a page out of Explore. */
export type ExploreListingBlocker =
  | { kind: 'private' }
  /** Shared with a project or an organization, so neither private nor public. */
  | { kind: 'not-public' }
  | { kind: StoredGateKind }
  /** Open access is picked but the gate is still stored; `saveLabel` is the button that removes it. */
  | { kind: 'unsaved'; saveLabel: string };

export interface ExploreListingAccess {
  visibility: string;
  /** The gate that decides: the stored one, or the picked one before the first publish. */
  gate: StoredGateKind | null;
  /** The access choice currently picked, when a gate is stored. */
  picked?: StoredGateKind | 'none';
}

/** Null when a public listing is allowed. Keep in sync with exploreListedFilter on the server. */
export function exploreListingBlocker({
  visibility,
  gate,
  picked,
}: ExploreListingAccess): ExploreListingBlocker | null {
  if (visibility === 'private') return { kind: 'private' };
  if (visibility !== 'public') return { kind: 'not-public' };
  if (!gate) return null;
  if (picked === 'none') return { kind: 'unsaved', saveLabel: removeGateLabel(gate) };
  return { kind: gate };
}

const BLOCKING_STEP: Record<ExploreListingBlocker['kind'], { label: string; Icon: typeof LockIcon }> = {
  private: { label: 'Private', Icon: LockIcon },
  'not-public': { label: 'Not public', Icon: LockIcon },
  passphrase: { label: 'Passphrase on', Icon: KeyIcon },
  domain: { label: 'Email domain only', Icon: DomainIcon },
  unsaved: { label: 'Not saved yet', Icon: PendingIcon },
};

const iconSx = { fontSize: '0.875rem' };
const stepSx = { display: 'flex', alignItems: 'center', gap: 0.5 };

export interface ExploreListingStepsProps {
  blocker: ExploreListingBlocker;
  onGoToBlocker?: () => void;
  testIdPrefix: string;
}

/** The short path from where the page is now to Explore. Only the step in the way is a button. */
export function ExploreListingSteps({ blocker, onGoToBlocker, testIdPrefix }: ExploreListingStepsProps) {
  const mode = useTheme().palette.mode;
  const { label, Icon } = BLOCKING_STEP[blocker.kind];
  const pageIsPublic = blocker.kind !== 'private' && blocker.kind !== 'not-public';
  const separator = <ChevronRightIcon aria-hidden sx={{ ...iconSx, color: 'text.tertiary' }} />;
  const blockingStep = (
    <Chip
      size="sm"
      variant="soft"
      color="warning"
      startDecorator={<Icon sx={iconSx} />}
      onClick={onGoToBlocker}
      slotProps={{
        action: {
          'aria-label': `${label}. Go to this setting`,
          // Joy names the button after the chip's text, which would win over the label above.
          'aria-labelledby': undefined,
          'data-testid': `${testIdPrefix}-blocking-step`,
        },
      }}
      sx={mode === 'light' ? { color: LIGHT_WARNING_TEXT } : undefined}
    >
      {label}
    </Chip>
  );

  return (
    <Box
      component="ol"
      aria-label="Steps to show this page in Explore"
      data-testid={`${testIdPrefix}-steps`}
      sx={{ display: 'flex', alignItems: 'center', gap: 0.5, listStyle: 'none', m: 0, my: 1, p: 0, pl: { sm: 3.5 } }}
    >
      {pageIsPublic && (
        <Box component="li" sx={stepSx}>
          <Chip size="sm" variant="soft" color="success" startDecorator={<CheckCircleIcon sx={iconSx} />}>
            Public
          </Chip>
        </Box>
      )}
      <Box component="li" aria-current="step" sx={stepSx}>
        {pageIsPublic && separator}
        {blockingStep}
      </Box>
      {!pageIsPublic && (
        <Box component="li" sx={stepSx}>
          {separator}
          <Chip size="sm" variant="soft" color="neutral">
            Open to anyone
          </Chip>
        </Box>
      )}
      <Box component="li" sx={{ ...stepSx, display: { xs: 'none', sm: 'flex' } }}>
        {separator}
        <Chip size="sm" variant="soft" color="neutral" startDecorator={<ExploreOutlinedIcon sx={iconSx} />}>
          Explore
        </Chip>
      </Box>
    </Box>
  );
}
