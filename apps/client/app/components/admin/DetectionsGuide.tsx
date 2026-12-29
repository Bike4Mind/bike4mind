import { useState, type ReactNode } from 'react';
import { Box, Button, IconButton, Stack, Typography } from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import { REVERSIBLE_TIER_ENFORCE_BAR, SHADOW_DETECTION_ENFORCE_BAR } from '@bike4mind/common';
import { AdminDialog } from './shared';
import { adminSurface } from './shared/adminStyles';

export const DETECTIONS_INTRO_DISMISSED_KEY = 'admin-shadow-detections-intro-dismissed';

const readDismissed = (): boolean => {
  try {
    return window.localStorage.getItem(DETECTIONS_INTRO_DISMISSED_KEY) === 'true';
  } catch {
    return false;
  }
};

const writeDismissed = () => {
  try {
    window.localStorage.setItem(DETECTIONS_INTRO_DISMISSED_KEY, 'true');
  } catch {
    // Best effort: the steps just show again on the next visit.
  }
};

const STEPS = [
  { title: '1. Open', text: 'a case and read why it was flagged' },
  { title: '2. Decide', text: 'if it is abuse' },
  { title: '3. Suspend', text: 'if it is. A verdict alone changes nothing' },
] as const;

/** The three steps a new reviewer needs, until dismissed in this browser. */
export function DetectionsFirstVisitSteps({ onOpenGuide }: { onOpenGuide: () => void }) {
  const [dismissed, setDismissed] = useState(readDismissed);
  if (dismissed) return null;
  return (
    <Stack
      direction="row"
      gap={1}
      alignItems={{ xs: 'flex-start', md: 'center' }}
      data-testid="shadow-detection-intro"
      sx={{ ...adminSurface, borderWidth: 1, borderStyle: 'solid', px: 2, py: 1 }}
    >
      <Stack
        component="ol"
        direction={{ xs: 'column', md: 'row' }}
        columnGap={2.5}
        rowGap={0.5}
        flexWrap="wrap"
        sx={{ flex: 1, minWidth: 0, m: 0, p: 0, listStyle: 'none' }}
      >
        {STEPS.map(step => (
          <Typography key={step.title} component="li" level="body-sm" sx={{ color: 'admin.inkSecondary' }}>
            <Box component="strong" sx={{ color: 'admin.ink', fontWeight: 600 }}>
              {step.title}
            </Box>{' '}
            {step.text}
          </Typography>
        ))}
      </Stack>
      <Button
        size="sm"
        variant="outlined"
        color="neutral"
        onClick={onOpenGuide}
        data-testid="shadow-detection-intro-guide-btn"
        // The page header has the same guide button, and a phone has no room for both.
        sx={{ flexShrink: 0, display: { xs: 'none', md: 'inline-flex' } }}
      >
        Read the full guide
      </Button>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        aria-label="Hide these steps"
        data-testid="shadow-detection-intro-dismiss-btn"
        onClick={() => {
          writeDismissed();
          setDismissed(true);
        }}
      >
        <CloseIcon />
      </IconButton>
    </Stack>
  );
}

const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;

const GuideSection = ({ title, children }: { title: string; children: ReactNode }) => (
  <Stack gap={0.5}>
    <Typography level="title-sm" component="h3">
      {title}
    </Typography>
    {children}
  </Stack>
);

const GuideList = ({ ordered = false, items }: { ordered?: boolean; items: readonly ReactNode[] }) => (
  <Box component={ordered ? 'ol' : 'ul'} sx={{ m: 0, pl: 2.5 }}>
    {items.map((item, index) => (
      <Typography key={index} component="li" level="body-sm" sx={{ display: 'list-item' }}>
        {item}
      </Typography>
    ))}
  </Box>
);

/** How the page works, on demand. The numbers come from the bars in common. */
export function DetectionsGuideDialog({ onClose }: { onClose: () => void }) {
  return (
    <AdminDialog title="How this page works" onClose={onClose} width={640} data-testid="shadow-detection-guide">
      <Stack gap={2}>
        <Typography level="body-sm">
          Detectors flag accounts that look like abuse. In shadow mode they record what they would have done without
          doing it; a person decides here.
        </Typography>
        <GuideSection title="Reviewing a case">
          <GuideList
            ordered
            items={[
              'Start at the top of the list and open a case.',
              'Choose Review evidence to see why it was flagged and what the linked accounts did.',
              'Pick a verdict when the evidence supports one. If you need more time, watch the group instead: its account list stays available, but a watch does not turn on alerts or enforcement.',
              'If it is abuse, suspend the accounts from the review or from their user pages. Suspending with an abuse reason also records the verdict on their open detections.',
            ]}
          />
        </GuideSection>
        <GuideSection title="Which verdict to pick">
          <GuideList
            items={[
              'Confirmed abuse: the evidence shows abuse.',
              'Legitimate human use: a real person using the product.',
              'Legitimate automation: an approved script or integration.',
              'Insufficient evidence: you cannot tell. This is a fine answer, and does not count against the detector.',
            ]}
          />
        </GuideSection>
        <GuideSection title="What changes an account">
          <Typography level="body-sm">
            A verdict never does. Suspending does. Separate account controls can also act on their own when enforcement
            is on; nothing on this page changes that setting.
          </Typography>
        </GuideSection>
        <GuideSection title="Why verdicts matter">
          <Typography level="body-sm">
            They score each detector. A detector needs {SHADOW_DETECTION_ENFORCE_BAR.minConclusive} clear verdicts, at
            least {percent(SHADOW_DETECTION_ENFORCE_BAR.minPrecision)} right, before anyone considers letting it suspend
            accounts on its own. Temporary limits need {REVERSIBLE_TIER_ENFORCE_BAR.minConclusive}, at least{' '}
            {percent(REVERSIBLE_TIER_ENFORCE_BAR.minPrecision)} right. Some detectors are review only and can never act.
          </Typography>
        </GuideSection>
      </Stack>
    </AdminDialog>
  );
}
