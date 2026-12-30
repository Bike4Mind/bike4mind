import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  flags: {} as Record<string, boolean>,
  rows: [] as { dataLakeId: string; name: string | null; subscribedAt: string; cadence: 'daily' | 'weekly' }[],
  mutate: vi.fn(),
  subscribe: vi.fn(),
  enabledArg: undefined as boolean | undefined,
  status: 'success' as 'success' | 'pending' | 'error',
  impersonating: false,
}));

vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (names: string[]) => Object.fromEntries(names.map(n => [n, !!h.flags[n]])),
}));
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useLakeDigestSubscriptions: (enabled?: boolean) => {
    h.enabledArg = enabled;
    return {
      data: h.status === 'success' ? h.rows : undefined,
      isPending: h.status === 'pending',
      isError: h.status === 'error',
    };
  },
  useSubscribeLakeDigest: () => ({ mutate: h.subscribe, isPending: false, variables: undefined }),
  useUnsubscribeLakeDigest: () => ({ mutate: h.mutate, isPending: false, variables: undefined }),
}));

vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (s: { impersonating: boolean }) => unknown) => select({ impersonating: h.impersonating }),
}));

import LakeDigestSection from './LakeDigestSection';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

describe('LakeDigestSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.flags = { EnableDataLakes: true, EnableLakeDigest: true };
    h.rows = [];
    h.status = 'success';
    h.impersonating = false;
  });

  it('renders nothing and reads nothing while EnableLakeDigest is off', () => {
    h.flags = { EnableDataLakes: true };
    const { container } = render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(container).toBeEmptyDOMElement();
    expect(h.enabledArg).toBe(false);
  });

  it('shows the empty state with no subscriptions', () => {
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-empty')).toHaveTextContent(
      'You are not subscribed to any lake digests.'
    );
  });

  it('shows a loading indicator, not the empty state, while loading', () => {
    h.status = 'pending';
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('settings-lake-digest-empty')).not.toBeInTheDocument();
  });

  it('shows the error line, not the empty state, when the load fails', () => {
    h.status = 'error';
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-error')).toHaveTextContent('Could not load your lake digests.');
    expect(screen.queryByTestId('settings-lake-digest-empty')).not.toBeInTheDocument();
  });

  it('renders nothing while impersonating', () => {
    h.impersonating = true;
    const { container } = render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(container).toBeEmptyDOMElement();
  });

  it('names a readable lake and falls back for a null name', () => {
    h.rows = [
      { dataLakeId: 'lake-a', name: 'Harbour notes', subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
      { dataLakeId: 'lake-b', name: null, subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
    ];
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-row-lake-a')).toHaveTextContent('Harbour notes');
    expect(screen.getByTestId('settings-lake-digest-row-lake-b')).toHaveTextContent(
      'A lake that is archived or no longer available to you'
    );
  });

  it('removes a subscription on click, including one with no readable name', () => {
    h.rows = [{ dataLakeId: 'lake-b', name: null, subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' }];
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    fireEvent.click(screen.getByTestId('settings-lake-digest-remove-lake-b'));
    expect(h.mutate).toHaveBeenCalledWith({ id: 'lake-b', name: undefined });
  });

  it('disables the cadence select for a row with no readable name', () => {
    h.rows = [
      { dataLakeId: 'lake-a', name: 'Harbour notes', subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
      { dataLakeId: 'lake-b', name: null, subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
    ];
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-cadence-lake-b')).toBeDisabled();
    expect(screen.getByTestId('settings-lake-digest-cadence-lake-a')).not.toBeDisabled();
  });

  it('labels each cadence select with its lake', () => {
    h.rows = [
      { dataLakeId: 'lake-a', name: 'Harbour notes', subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
      { dataLakeId: 'lake-b', name: null, subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
    ];
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-cadence-lake-a')).toHaveAttribute(
      'aria-label',
      'Digest frequency for Harbour notes'
    );
    expect(screen.getByTestId('settings-lake-digest-cadence-lake-b')).toHaveAttribute(
      'aria-label',
      'Digest frequency for A lake that is archived or no longer available to you'
    );
  });

  it('shows each lake cadence and switches it through the select', async () => {
    h.rows = [
      { dataLakeId: 'lake-a', name: 'Harbour notes', subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'weekly' },
      { dataLakeId: 'lake-b', name: 'Tide tables', subscribedAt: '2026-12-01T00:00:00.000Z', cadence: 'daily' },
    ];
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-cadence-lake-a')).toHaveTextContent('Weekly');
    expect(screen.getByTestId('settings-lake-digest-cadence-lake-b')).toHaveTextContent('Daily');

    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByTestId('settings-lake-digest-cadence-lake-a'));
    await user.click(await screen.findByRole('option', { name: 'Daily' }));
    expect(h.subscribe).toHaveBeenCalledWith({ id: 'lake-a', name: 'Harbour notes', cadence: 'daily' });
    expect(h.mutate).not.toHaveBeenCalled();
    expect(within(screen.getByTestId('settings-lake-digest-row-lake-b')).queryByRole('option')).toBeNull();
  });
});
