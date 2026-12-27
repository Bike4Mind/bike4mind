import React from 'react';
import { Box, Stack, Typography } from '@mui/joy';
import type { DetectionCaseUsage } from '@bike4mind/common';
import { InlineBar, StatStrip, StatTile, relativeTime } from './shared';

const muted = { color: 'admin.inkMuted' } as const;

const credits = (value: number) => Math.round(value).toLocaleString();

const plural = (count: number, word: string) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;

const shareText = (part: number, total: number) => {
  const percent = Math.round((part / total) * 100);
  return percent === 0 && part > 0 ? '<1%' : `${percent}%`;
};

const UsageRow: React.FC<{ label: string; detail: string; value: number; total: number; testId: string }> = ({
  label,
  detail,
  value,
  total,
  testId,
}) => (
  <Stack direction="row" gap={1.5} alignItems="center" flexWrap="wrap" data-testid={testId}>
    <Typography level="body-sm" sx={{ flex: '1 1 10rem', minWidth: 0, overflowWrap: 'anywhere' }}>
      {label}
    </Typography>
    <InlineBar value={value} max={total} />
    <Typography level="body-sm" sx={{ ...muted, fontVariantNumeric: 'tabular-nums' }}>
      {`${detail}, ${shareText(value, total)}`}
    </Typography>
  </Stack>
);

/** The case's 30-day spend in the review dialog: when it was last charged, how much, and on which models. */
export const DetectionCaseUsageSummary: React.FC<{ usage: DetectionCaseUsage; memberCount: number; now: number }> = ({
  usage,
  memberCount,
  now,
}) => {
  // Dates arrive as ISO strings over the wire.
  const last = usage.lastChargeAt ? new Date(usage.lastChargeAt) : null;
  const first = usage.firstChargeAt ? new Date(usage.firstChargeAt) : null;
  return (
    <Stack gap={1} data-testid="detection-case-usage">
      <StatStrip aria-label="Case usage">
        <StatTile
          label="Last charge"
          value={<span data-testid="detection-case-usage-last-charge">{last ? relativeTime(last, now) : 'None'}</span>}
          comparison={first ? `First charge ${relativeTime(first, now)}` : 'No charges in 30 days'}
        />
        <StatTile
          label="Spent in 30 days"
          value={<span data-testid="detection-case-usage-credits">{`${credits(usage.credits)} credits`}</span>}
          comparison={`${usage.chargedAccounts.toLocaleString()} of ${plural(memberCount, 'account')} charged`}
        />
      </StatStrip>
      <Box component="section" aria-labelledby="detection-case-usage-models-heading">
        <Typography id="detection-case-usage-models-heading" level="title-sm" sx={{ mb: 0.5 }}>
          How the credits were used
        </Typography>
        {usage.credits > 0 ? (
          <Stack gap={0.5} data-testid="detection-case-usage-models">
            {usage.models.map(({ model, credits: modelCredits, calls }) => (
              <UsageRow
                key={model ?? ''}
                label={model ?? 'Model not recorded'}
                detail={`${credits(modelCredits)} credits, ${plural(calls, 'call')}`}
                value={modelCredits}
                total={usage.credits}
                testId={`detection-case-usage-model-${model ?? 'unrecorded'}`}
              />
            ))}
            {usage.otherCredits > 0 && (
              <UsageRow
                label="Other models"
                detail={`${credits(usage.otherCredits)} credits`}
                value={usage.otherCredits}
                total={usage.credits}
                testId="detection-case-usage-model-other"
              />
            )}
          </Stack>
        ) : (
          <Typography level="body-sm" sx={muted} data-testid="detection-case-usage-none">
            No credits used in the last 30 days.
          </Typography>
        )}
      </Box>
    </Stack>
  );
};
