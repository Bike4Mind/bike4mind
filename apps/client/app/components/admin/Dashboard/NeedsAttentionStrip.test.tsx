import React from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const m = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => m.navigate }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { isAdmin: true } }) }));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (state: { impersonating: boolean }) => unknown) => select({ impersonating: false }),
}));
vi.mock('@client/app/hooks/data/adminActionCounts', () => ({
  useAdminActionCounts: () => ({ data: {}, isLoading: false, isError: false, refetch: vi.fn() }),
}));
vi.mock('@client/app/hooks/data/campaignWatches', () => ({
  canUseCampaignWatches: () => true,
  useCampaignWatches: () => ({ data: { pages: [{ items: [{}, {}], nextCursor: null }] } }),
}));

import { NeedsAttentionStrip } from './NeedsAttentionStrip';

const appTheme = extendTheme({ ...getThemeConfig() });

beforeEach(() => vi.clearAllMocks());

it('opens the Watching view from the open campaign watches item', () => {
  const onNavigate = vi.fn();
  render(
    <CssVarsProvider theme={appTheme}>
      <NeedsAttentionStrip onNavigate={onNavigate} />
    </CssVarsProvider>
  );
  fireEvent.click(screen.getByTestId('admin-dashboard-attention-campaignWatches'));
  expect(m.navigate).toHaveBeenCalledWith({
    to: '/admin',
    search: { tab: 'shadow-detections', detectionView: 'watching' },
  });
  // Setting the tab store as well would rebuild the URL without the view.
  expect(onNavigate).not.toHaveBeenCalled();
});
