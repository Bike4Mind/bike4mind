import { useState, type KeyboardEvent } from 'react';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Sheet from '@mui/joy/Sheet';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import { useNavigate } from '@tanstack/react-router';
import type { WhatsNewFile } from '@shared/whatsNew';
import { whatsNewCardFor, type WhatsNewCardText } from '@shared/whatsNewNotes';
import { CloseIcon } from './icons';
import { BUNDLED_WHATS_NEW, requestWhatsNewReveal, useWhatsNewLaunch } from './whatsNewData';

const EDGE = 12;

export interface WhatsNewCardProps {
  text: WhatsNewCardText;
  onDismiss: () => void;
  onSeeWhatsNew: () => void;
  /** Positioned inside the shell's pane rather than over the window; same as UpdateNotice. */
  contained?: boolean;
}

/** "Updated to X": the once-per-upgrade card, in the update notice's corner and shape. */
export function WhatsNewCard({ text, onDismiss, onSeeWhatsNew, contained = false }: WhatsNewCardProps) {
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    onDismiss();
  };

  return (
    <Sheet
      variant="outlined"
      role="status"
      onKeyDown={onKeyDown}
      data-testid="whats-new-card"
      sx={{
        position: contained ? 'absolute' : 'fixed',
        bottom: EDGE,
        right: EDGE,
        zIndex: contained ? 1 : 'snackbar',
        width: `min(280px, calc(100% - ${2 * EDGE}px))`,
        p: 1.5,
        borderRadius: 'md',
        boxShadow: 'md',
      }}
    >
      <Stack spacing={1.25} useFlexGap>
        <Stack spacing={0.25} useFlexGap>
          <Stack direction="row" spacing={1} useFlexGap alignItems="center">
            <Typography level="title-sm" sx={{ flex: 1, minWidth: 0 }} data-testid="whats-new-card-title">
              {text.title}
            </Typography>
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              onClick={onDismiss}
              aria-label="Dismiss"
              sx={{ m: -1 }}
              data-testid="whats-new-card-close-btn"
            >
              <CloseIcon />
            </IconButton>
          </Stack>
          <Typography level="body-xs" sx={{ overflowWrap: 'anywhere' }} data-testid="whats-new-card-summary">
            {text.summary}
          </Typography>
        </Stack>
        <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" sx={{ justifyContent: 'flex-end' }}>
          <Button
            size="sm"
            variant="plain"
            color="neutral"
            onClick={onDismiss}
            data-testid="whats-new-card-dismiss-btn"
          >
            Dismiss
          </Button>
          <Button
            size="sm"
            variant="solid"
            color="primary"
            onClick={onSeeWhatsNew}
            data-testid="whats-new-card-see-btn"
          >
            See what&apos;s new
          </Button>
        </Stack>
      </Stack>
    </Sheet>
  );
}

/** The card wired to main: shown when this launch earned one, until dismissed or opened. */
export function AppWhatsNewCard({
  contained,
  notes = BUNDLED_WHATS_NEW,
}: {
  contained?: boolean;
  notes?: WhatsNewFile;
}) {
  const { state } = useWhatsNewLaunch();
  const navigate = useNavigate();
  const [closed, setClosed] = useState(false);
  if (closed || state.status !== 'ready') return null;
  const { launch } = state;
  const text = whatsNewCardFor(launch, notes);
  if (!text) return null;

  const markSeen = () => {
    setClosed(true);
    window.b4m.whatsNew
      .markSeen(launch.currentVersion)
      .catch((error: unknown) => console.warn('[whats-new] could not record the seen version', error));
  };

  return (
    <WhatsNewCard
      text={text}
      contained={contained}
      onDismiss={markSeen}
      onSeeWhatsNew={() => {
        markSeen();
        requestWhatsNewReveal();
        // The same destination as the account menu's version row.
        void navigate({ to: '/settings', search: { section: 'about' } });
      }}
    />
  );
}
