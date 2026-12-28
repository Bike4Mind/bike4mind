import React from 'react';
import { Box, Stack, Typography } from '@mui/joy';
import type { DetectionCaseUsage } from '@bike4mind/common';
import { withCreditUnit } from '@client/app/utils/formatUsd';
import { InlineBar, StatStrip, StatTile, relativeTime } from './shared';

const muted = { color: 'admin.inkMuted' } as const;

export const formatCaseCredits = (value: number) => {
  const rounded = Math.round(value);
  return rounded === 0 && value > 0 ? '<1' : rounded.toLocaleString();
};

const creditsText = (value: number) => withCreditUnit(formatCaseCredits(value));

const plural = (count: number, word: string) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;

const shareText = (part: number, total: number) => {
  const percent = Math.round((part / total) * 100);
  return percent === 0 && part > 0 ? '<1%' : `${percent}%`;
};

const atRiskDetail = ({ activeAccounts, workingKeys }: DetectionCaseUsage['atRisk']) =>
  activeAccounts === 0
    ? 'No active accounts'
    : `${plural(activeAccounts, 'active account')}, ${workingKeys === 0 ? 'no working keys' : plural(workingKeys, 'working key')}`;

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

/**
 * The case's credit use in the review dialog: whether it is still running, what its active accounts can still
 * use, and its 30-day spend by model.
 */
export const DetectionCaseUsageSummary: React.FC<{ usage: DetectionCaseUsage; memberCount: number; now: number }> = ({
  usage,
  memberCount,
  now,
}) => {
  const modelsHeadingId = React.useId();
  // Dates arrive as ISO strings over the wire.
  const last = usage.lastUsageAt ? new Date(usage.lastUsageAt) : null;
  const first = usage.firstUsageAt ? new Date(usage.firstUsageAt) : null;
  return (
    <Stack gap={1} data-testid="detection-case-usage">
      <StatStrip aria-label="Case usage">
        <StatTile
          label="Last credit use"
          value={<span data-testid="detection-case-usage-last-usage">{last ? relativeTime(last, now) : 'None'}</span>}
          comparison={
            last
              ? `${usage.accountsUsed24h.toLocaleString()} of ${plural(memberCount, 'account')} used in 24h`
              : 'No credit use in 30 days'
          }
          footer={
            first && (
              <Typography level="body-xs" sx={muted}>
                {`First credit use ${relativeTime(first, now)}`}
              </Typography>
            )
          }
        />
        <StatTile
          label="Still at risk"
          value={
            <span data-testid="detection-case-usage-at-risk">
              {usage.atRisk.credits === null ? 'Unknown' : creditsText(usage.atRisk.credits)}
            </span>
          }
          comparison={atRiskDetail(usage.atRisk)}
        />
        <StatTile
          label="Credit use in 30 days"
          value={<span data-testid="detection-case-usage-credits">{creditsText(usage.credits)}</span>}
          comparison={`${usage.accountsWithUsage.toLocaleString()} of ${plural(memberCount, 'account')} with usage`}
        />
      </StatStrip>
      {usage.credits > 0 && (
        <Typography level="body-xs" sx={muted}>
          Includes credits written off.
        </Typography>
      )}
      {usage.partial && (
        <Typography level="body-xs" sx={muted}>
          These numbers cover the listed accounts. Some case accounts were omitted.
        </Typography>
      )}
      <Box component="section" aria-labelledby={modelsHeadingId}>
        <Typography id={modelsHeadingId} level="title-sm" sx={{ mb: 0.5 }}>
          How the credits were used
        </Typography>
        {usage.credits > 0 ? (
          <Stack gap={0.5} data-testid="detection-case-usage-models">
            {usage.models.map(({ model, credits: modelCredits, events }) => (
              <UsageRow
                key={model === null ? 'unrecorded' : `model:${model}`}
                label={model ?? 'Model not recorded'}
                detail={`${creditsText(modelCredits)}, ${plural(events, 'event')}`}
                value={modelCredits}
                total={usage.credits}
                testId={model === null ? 'detection-case-usage-unrecorded' : `detection-case-usage-model-${model}`}
              />
            ))}
            {usage.otherCredits > 0 && (
              <UsageRow
                label="Other usage"
                detail={creditsText(usage.otherCredits)}
                value={usage.otherCredits}
                total={usage.credits}
                testId="detection-case-usage-other"
              />
            )}
          </Stack>
        ) : (
          <Typography level="body-sm" sx={muted} data-testid="detection-case-usage-none">
            {usage.partial ? 'No usage recorded for the listed accounts.' : 'No credits used in the last 30 days.'}
          </Typography>
        )}
      </Box>
    </Stack>
  );
};
