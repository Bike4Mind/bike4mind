import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  flags: {} as Record<string, boolean>,
  rows: [] as { dataLakeId: string; name: string | null; subscribedAt: string }[],
  mutate: vi.fn(),
  enabledArg: undefined as boolean | undefined,
}));

vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (names: string[]) => Object.fromEntries(names.map(n => [n, !!h.flags[n]])),
}));
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useLakeDigestSubscriptions: (enabled?: boolean) => {
    h.enabledArg = enabled;
    return { data: h.rows };
  },
  useUnsubscribeLakeDigest: () => ({ mutate: h.mutate, isPending: false, variables: undefined }),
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

  it('names a readable lake and falls back for a null name', () => {
    h.rows = [
      { dataLakeId: 'lake-a', name: 'Harbour notes', subscribedAt: '2026-12-01T00:00:00.000Z' },
      { dataLakeId: 'lake-b', name: null, subscribedAt: '2026-12-01T00:00:00.000Z' },
    ];
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    expect(screen.getByTestId('settings-lake-digest-row-lake-a')).toHaveTextContent('Harbour notes');
    expect(screen.getByTestId('settings-lake-digest-row-lake-b')).toHaveTextContent(
      'A lake you no longer have access to'
    );
  });

  it('removes a subscription on click, including one with no readable name', () => {
    h.rows = [{ dataLakeId: 'lake-b', name: null, subscribedAt: '2026-12-01T00:00:00.000Z' }];
    render(<LakeDigestSection />, { wrapper: TestWrapper });
    fireEvent.click(screen.getByTestId('settings-lake-digest-remove-lake-b'));
    expect(h.mutate).toHaveBeenCalledWith({ id: 'lake-b', name: undefined });
  });
});
