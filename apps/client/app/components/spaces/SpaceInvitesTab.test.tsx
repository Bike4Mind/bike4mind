import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ invite: vi.fn() }));

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@client/app/hooks/data/spaces', () => ({
  useSpaceInvites: () => ({ data: [], isError: false }),
  useInviteToSpace: () => ({ mutate: h.invite, isPending: false }),
  useCancelSpaceInvite: () => ({ mutate: vi.fn(), isPending: false }),
}));

import SpaceInvitesTab from './SpaceInvitesTab';

const appTheme = extendTheme({ ...getThemeConfig() });

beforeEach(() => vi.clearAllMocks());

describe('SpaceInvitesTab email validation', () => {
  const renderTab = () =>
    render(
      <CssVarsProvider theme={appTheme}>
        <SpaceInvitesTab spaceId="s1" />
      </CssVarsProvider>
    );

  it('explains a malformed address and keeps Send disabled', () => {
    renderTab();
    expect(screen.queryByTestId('space-invite-email-error')).toBeNull();
    fireEvent.change(screen.getByTestId('space-invite-email-input'), { target: { value: 'not-an-email' } });
    expect(screen.getByTestId('space-invite-email-error')).toHaveTextContent('Enter a valid email address.');
    expect(screen.getByTestId('space-invite-send-btn')).toBeDisabled();
  });

  it('clears the message for a valid address', () => {
    renderTab();
    fireEvent.change(screen.getByTestId('space-invite-email-input'), { target: { value: 'a@b.co' } });
    expect(screen.queryByTestId('space-invite-email-error')).toBeNull();
    fireEvent.click(screen.getByTestId('space-invite-send-btn'));
    expect(h.invite).toHaveBeenCalledWith('a@b.co', expect.anything());
  });
});
