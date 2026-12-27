import React from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { DetectionCaseUsage } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { DetectionCaseUsageSummary } from './DetectionCaseUsage';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const NOW = new Date('2026-11-01T12:00:00Z').getTime();
const HOUR = 60 * 60_000;

const usage = (over: Partial<DetectionCaseUsage> = {}): DetectionCaseUsage => ({
  credits: 2000,
  chargedAccounts: 2,
  firstChargeAt: new Date(NOW - 3 * 24 * HOUR),
  lastChargeAt: new Date(NOW - 2 * HOUR),
  models: [
    { model: 'model-a', credits: 1500, calls: 30 },
    { model: null, credits: 495, calls: 1 },
  ],
  otherCredits: 5,
  ...over,
});

const renderUsage = (value: DetectionCaseUsage, memberCount = 3) =>
  render(
    <TestWrapper>
      <DetectionCaseUsageSummary usage={value} memberCount={memberCount} now={NOW} />
    </TestWrapper>
  );

describe('DetectionCaseUsageSummary', () => {
  it('shows the last and first charge, the total and the charged accounts', () => {
    renderUsage(usage());

    expect(screen.getByTestId('detection-case-usage-last-charge')).toHaveTextContent('2 hours ago');
    expect(screen.getByText('First charge 3 days ago')).toBeInTheDocument();
    expect(screen.getByTestId('detection-case-usage-credits')).toHaveTextContent('2,000 credits');
    expect(screen.getByText('2 of 3 accounts charged')).toBeInTheDocument();
  });

  it('lists each model with its credits, calls and share of the spend, then the rest', () => {
    renderUsage(usage());

    expect(screen.getByTestId('detection-case-usage-model-model-a')).toHaveTextContent(
      'model-a1,500 credits, 30 calls, 75%'
    );
    expect(screen.getByTestId('detection-case-usage-model-unrecorded')).toHaveTextContent(
      'Model not recorded495 credits, 1 call, 25%'
    );
    expect(screen.getByTestId('detection-case-usage-model-other')).toHaveTextContent('Other models5 credits, <1%');
  });

  it('leaves out the other-models row when the listed models cover the spend', () => {
    renderUsage(usage({ credits: 1995, otherCredits: 0 }));

    expect(screen.queryByTestId('detection-case-usage-model-other')).not.toBeInTheDocument();
  });

  it('says so when the case has no spend', () => {
    renderUsage(
      usage({ credits: 0, chargedAccounts: 0, firstChargeAt: null, lastChargeAt: null, models: [], otherCredits: 0 })
    );

    expect(screen.getByTestId('detection-case-usage-last-charge')).toHaveTextContent('None');
    expect(screen.getByText('No charges in 30 days')).toBeInTheDocument();
    expect(screen.getByTestId('detection-case-usage-none')).toHaveTextContent('No credits used in the last 30 days.');
    expect(screen.queryByTestId('detection-case-usage-models')).not.toBeInTheDocument();
  });

  it('reads charge times sent as ISO strings', () => {
    const wire = {
      ...usage(),
      lastChargeAt: new Date(NOW - 5 * 60_000).toISOString(),
    } as unknown as DetectionCaseUsage;

    renderUsage(wire);

    expect(screen.getByTestId('detection-case-usage-last-charge')).toHaveTextContent('5 minutes ago');
  });
});
