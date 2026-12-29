import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@client/app/hooks/data/friends', () => ({
  useRespondToFriendRequest: () => ({ mutate: vi.fn() }),
  useUnfriend: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/user', () => ({
  useGetFriendRequests: () => ({ data: [] }),
  useGetFriends: () => ({ data: [] }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: null }) }));
vi.mock('@client/app/components/ProfileModal/CommunityTabContent/AddFriendModal', () => ({
  useAddFriendModal: () => vi.fn(),
}));
vi.mock('@client/app/components/Session/SearchBar', () => ({ default: () => null }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));

import { FriendRow } from './FriendsSection';

const appTheme = extendTheme({ ...getThemeConfig() });

const statusColorIn = (mode: 'light' | 'dark') => {
  render(
    <CssVarsProvider theme={appTheme} defaultMode={mode} modeStorageKey={`friends-section-test-${mode}`}>
      <FriendRow id="f1" userId="u1" name="Friend" isOnline />
    </CssVarsProvider>
  );
  const status = screen.getByTestId('friends-row-status');
  expect(status.textContent).toBe('Online');
  return getComputedStyle(status).color;
};

describe('FriendRow online status colour', () => {
  it('is green[950] in light mode', () => {
    expect(statusColorIn('light')).toBe('rgb(22, 114, 48)');
  });

  it('stays green[800] in dark mode', () => {
    expect(statusColorIn('dark')).toBe('rgb(31, 184, 75)');
  });
});
