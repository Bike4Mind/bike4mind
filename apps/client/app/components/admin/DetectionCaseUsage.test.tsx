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
  accountsWithUsage: 2,
  firstUsageAt: new Date(NOW - 3 * 24 * HOUR),
  lastUsageAt: new Date(NOW - 2 * HOUR),
  models: [
    { model: 'model-a', credits: 1500, events: 30 },
    { model: null, credits: 495, events: 1 },
  ],
  otherCredits: 5,
  partial: false,
  ...over,
});

const renderUsage = (value: DetectionCaseUsage, memberCount = 3) =>
  render(
    <TestWrapper>
      <DetectionCaseUsageSummary usage={value} memberCount={memberCount} now={NOW} />
    </TestWrapper>
  );

describe('DetectionCaseUsageSummary', () => {
  it('shows the last and first usage, the total and the accounts with usage', () => {
    renderUsage(usage());

    expect(screen.getByTestId('detection-case-usage-last-usage')).toHaveTextContent('2 hours ago');
    expect(screen.getByText('First credit use 3 days ago')).toBeInTheDocument();
    expect(screen.getByTestId('detection-case-usage-credits')).toHaveTextContent('2,000 credits');
    expect(screen.getByText('2 of 3 accounts with usage')).toBeInTheDocument();
  });

  it('lists each model with its credits, events and share of the spend, then the rest', () => {
    renderUsage(usage());

    expect(screen.getByTestId('detection-case-usage-model-model-a')).toHaveTextContent(
      'model-a1,500 credits, 30 events, 75%'
    );
    expect(screen.getByTestId('detection-case-usage-unrecorded')).toHaveTextContent(
      'Model not recorded495 credits, 1 event, 25%'
    );
    expect(screen.getByTestId('detection-case-usage-other')).toHaveTextContent('Other usage5 credits, <1%');
  });

  it('leaves out the other-models row when the listed models cover the spend', () => {
    renderUsage(usage({ credits: 1995, otherCredits: 0 }));

    expect(screen.queryByTestId('detection-case-usage-other')).not.toBeInTheDocument();
  });

  it('says so when the case has no spend', () => {
    renderUsage(
      usage({ credits: 0, accountsWithUsage: 0, firstUsageAt: null, lastUsageAt: null, models: [], otherCredits: 0 })
    );

    expect(screen.getByTestId('detection-case-usage-last-usage')).toHaveTextContent('None');
    expect(screen.getByText('No credit use in 30 days')).toBeInTheDocument();
    expect(screen.getByTestId('detection-case-usage-none')).toHaveTextContent('No credits used in the last 30 days.');
    expect(screen.queryByTestId('detection-case-usage-models')).not.toBeInTheDocument();
  });

  it('distinguishes a small positive total from zero credits', () => {
    renderUsage(usage({ credits: 0.1, models: [{ model: 'model-a', credits: 0.1, events: 1 }], otherCredits: 0 }));

    expect(screen.getByTestId('detection-case-usage-credits')).toHaveTextContent('<1 credits');
    expect(screen.getByTestId('detection-case-usage-model-model-a')).toHaveTextContent('<1 credits, 1 event, 100%');
  });

  it('identifies an empty breakdown of a partial case as limited to the listed accounts', () => {
    renderUsage(
      usage({
        credits: 0,
        accountsWithUsage: 0,
        firstUsageAt: null,
        lastUsageAt: null,
        models: [],
        otherCredits: 0,
        partial: true,
      })
    );

    expect(screen.getByText('Usage covers the listed accounts. Some case accounts were omitted.')).toBeInTheDocument();
    expect(screen.getByTestId('detection-case-usage-none')).toHaveTextContent(
      'No usage recorded for the listed accounts.'
    );
  });

  it('reads usage times sent as ISO strings', () => {
    const wire = {
      ...usage(),
      lastUsageAt: new Date(NOW - 5 * 60_000).toISOString(),
    } as unknown as DetectionCaseUsage;

    renderUsage(wire);

    expect(screen.getByTestId('detection-case-usage-last-usage')).toHaveTextContent('5 minutes ago');
  });
});
