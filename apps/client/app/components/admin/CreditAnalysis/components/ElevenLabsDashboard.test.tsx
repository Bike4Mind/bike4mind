import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import React from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import {
  voicePlanMinuteStatus,
  type ElevenLabsUsageResponse,
  type ElevenLabsUsageTotals,
  type ElevenLabsVoicePlanStatus,
} from '@bike4mind/common';

const mockUseElevenLabsUsage = vi.fn();
const mockNavigate = vi.fn();

vi.mock('../hooks/useElevenLabsUsage', () => ({
  useElevenLabsUsage: (...args: unknown[]) => mockUseElevenLabsUsage(...args),
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mockNavigate }));
vi.mock('recharts', async importOriginal => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import { ElevenLabsDashboard, fillCycleDays } from './ElevenLabsDashboard';

const appTheme = extendTheme({ ...getThemeConfig() });
const renderDashboard = () =>
  render(
    <CssVarsProvider theme={appTheme}>
      <ElevenLabsDashboard />
    </CssVarsProvider>
  );

const totals = (overrides: Partial<ElevenLabsUsageTotals> = {}): ElevenLabsUsageTotals => ({
  requests: 0,
  credits: 0,
  agentMinutes: 0,
  failedRequests: 0,
  possiblyBilledCredits: 0,
  ...overrides,
});

const usage: ElevenLabsUsageResponse = {
  cycle: { from: '2026-03-15T00:00:00.000Z', to: '2026-04-15T00:00:00.000Z', startDay: 15 },
  plan: { monthlyCredits: 1000, agentMinutes: null },
  platform: totals({ requests: 3, credits: 250, agentMinutes: 2, failedRequests: 1, possiblyBilledCredits: 30 }),
  userKeys: totals({ requests: 4, credits: 40 }),
  unknownKeySourceRequests: 2,
  byProduct: [{ product: 'text_to_speech', ...totals({ requests: 2, credits: 250 }) }],
  byModel: [
    {
      product: 'text_to_speech',
      model: 'eleven_multilingual_v2',
      units: 250,
      ...totals({ requests: 2, credits: 250 }),
    },
  ],
  byUser: [{ userId: 'u1', userLabel: 'Ada', ...totals({ requests: 2, credits: 250 }) }],
  byDay: [{ day: '2026-03-16', ...totals({ requests: 2, credits: 250 }) }],
  voice: {
    minutes: voicePlanMinuteStatus({ usedMinutes: 2, planMinutes: 0, warnPercent: 70, pausePercent: 90 }),
    activeCalls: 3,
    currentCycle: true,
  },
};

/** The fixture with the plan minutes set and `usedMinutes` of 200 used. */
const withMinutes = (usedMinutes: number, voice: Partial<ElevenLabsVoicePlanStatus> = {}) => ({
  ...usage,
  plan: { ...usage.plan, agentMinutes: 200 },
  platform: { ...usage.platform, agentMinutes: usedMinutes },
  voice: {
    ...usage.voice,
    minutes: voicePlanMinuteStatus({ usedMinutes, planMinutes: 200, warnPercent: 70, pausePercent: 90 }),
    ...voice,
  },
});

const query = (overrides: object = {}) => ({
  data: usage,
  isLoading: false,
  isFetching: false,
  error: null,
  refetch: vi.fn(),
  ...overrides,
});

describe('ElevenLabsDashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseElevenLabsUsage.mockReturnValue(query());
  });

  it('shows plan usage against the allowance and the breakdowns', () => {
    renderDashboard();

    expect(mockUseElevenLabsUsage).toHaveBeenCalledWith(0);
    expect(screen.getByText('25% of 1,000')).toBeInTheDocument();
    expect(screen.getByText('Set plan minutes to track usage')).toBeInTheDocument();
    expect(screen.queryByTestId('elevenlabs-agent-minutes-meter')).not.toBeInTheDocument();
    expect(screen.getByText('1 failed request')).toBeInTheDocument();
    expect(screen.getByTestId('elevenlabs-cycle-note')).toHaveTextContent('2026-03-15 to 2026-04-14 (UTC)');
    expect(screen.getByTestId('elevenlabs-cycle-note')).toHaveTextContent('2 requests with no recorded key source');
    expect(within(screen.getByTestId('elevenlabs-products-table')).getByText('Text to speech')).toBeInTheDocument();
    expect(within(screen.getByTestId('elevenlabs-models-table')).getByText('250 characters')).toBeInTheDocument();
    expect(within(screen.getByTestId('elevenlabs-users-table')).getByText('Ada')).toBeInTheDocument();
  });

  it('shows the calls in progress for the current cycle only', () => {
    renderDashboard();
    const tile = screen.getByText('Calls in progress').closest('[data-testid="admin-stat-tile"]') as HTMLElement;
    expect(within(tile).getByText('3')).toBeInTheDocument();

    mockUseElevenLabsUsage.mockReturnValue(
      query({ data: { ...usage, voice: { ...usage.voice, activeCalls: null, currentCycle: false } } })
    );
    renderDashboard();
    expect(screen.getAllByText('Calls in progress')).toHaveLength(1);
  });

  it('meters the agent minutes: neutral below the warning threshold', () => {
    mockUseElevenLabsUsage.mockReturnValue(query({ data: withMinutes(100) }));
    renderDashboard();
    const meter = screen.getByTestId('elevenlabs-agent-minutes-meter');
    expect(meter).toHaveAttribute('data-state', 'neutral');
    expect(meter).toHaveAttribute('aria-label', 'Agent minutes used this cycle');
    expect(meter).toHaveAttribute('aria-valuenow', '100');
    expect(meter).toHaveAttribute('aria-valuemax', '200');
    expect(screen.queryByTestId('elevenlabs-minutes-warn-chip')).not.toBeInTheDocument();
    expect(screen.queryByTestId('elevenlabs-free-paused-chip')).not.toBeInTheDocument();
  });

  it('meters the agent minutes: warning at the warning threshold', () => {
    mockUseElevenLabsUsage.mockReturnValue(query({ data: withMinutes(140) }));
    renderDashboard();
    expect(screen.getByTestId('elevenlabs-agent-minutes-meter')).toHaveAttribute('data-state', 'warn');
    expect(screen.getByTestId('elevenlabs-minutes-warn-chip')).toHaveTextContent('Over 70% of plan');
  });

  it('meters the agent minutes: free voice paused at the pause threshold', () => {
    mockUseElevenLabsUsage.mockReturnValue(query({ data: withMinutes(180) }));
    renderDashboard();
    expect(screen.getByTestId('elevenlabs-agent-minutes-meter')).toHaveAttribute('data-state', 'paused');
    expect(screen.getByTestId('elevenlabs-free-paused-chip')).toHaveTextContent('Free voice paused');
    expect(screen.queryByTestId('elevenlabs-minutes-warn-chip')).not.toBeInTheDocument();
  });

  it('keeps a past cycle neutral whatever it used', () => {
    mockUseElevenLabsUsage.mockReturnValue(
      query({ data: withMinutes(190, { currentCycle: false, activeCalls: null }) })
    );
    renderDashboard();
    expect(screen.getByTestId('elevenlabs-agent-minutes-meter')).toHaveAttribute('data-state', 'neutral');
    expect(screen.queryByTestId('elevenlabs-free-paused-chip')).not.toBeInTheDocument();
  });

  it('reads an earlier cycle from the cycle filter', () => {
    renderDashboard();
    fireEvent.click(screen.getByTestId('admin-filter-cycle'));
    fireEvent.click(screen.getByTestId('admin-filter-cycle-1'));
    expect(mockUseElevenLabsUsage).toHaveBeenLastCalledWith(1);
  });

  it('shows the loading state', () => {
    mockUseElevenLabsUsage.mockReturnValue(query({ data: undefined, isLoading: true }));
    renderDashboard();
    expect(screen.getByTestId('elevenlabs-loading')).toBeInTheDocument();
  });

  it('shows the error and retries', () => {
    const refetch = vi.fn();
    mockUseElevenLabsUsage.mockReturnValue(query({ data: undefined, error: new Error('boom'), refetch }));
    renderDashboard();

    expect(screen.getByText('boom')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('admin-error-retry-btn'));
    expect(refetch).toHaveBeenCalled();
  });

  it('opens the plan settings in Admin Settings', () => {
    renderDashboard();
    fireEvent.click(screen.getByTestId('elevenlabs-plan-settings-btn'));

    const { to, search } = mockNavigate.mock.calls[0][0];
    expect(to).toBe('/admin');
    expect(search({})).toMatchObject({ section: 'aiConfiguration', q: 'elevenLabsPlan' });
  });
});

describe('fillCycleDays', () => {
  it('fills idle days with zero up to now', () => {
    const filled = fillCycleDays(usage.cycle, usage.byDay, new Date('2026-03-17T12:00:00Z'));
    expect(filled).toEqual([
      { day: '2026-03-15', value: 0 },
      { day: '2026-03-16', value: 250 },
      { day: '2026-03-17', value: 0 },
    ]);
  });
});
