import type { ReactNode } from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import { AdminTab } from '../adminSidebarConfig';
import { PlatformHealthCard, RevenueMovementCard } from './HealthAndRevenue';
import { NewSignupsTile } from '../Signups/NewSignupsTile';

const user = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.current }) }));
vi.mock('@client/app/hooks/useAccessToken', () => ({
  useAccessToken: (select: (state: { impersonating: boolean }) => unknown) => select({ impersonating: false }),
}));
vi.mock('@client/app/hooks/data/adminActionCounts', () => ({
  useAdminActionCounts: () => ({ data: undefined, isLoading: true, isError: false }),
}));
vi.mock('@client/app/hooks/data/admin', () => ({
  useSecurityIncidentSignals: () => ({ data: undefined, isLoading: true, isError: false }),
}));
vi.mock('../Signups/useSignupTimeseries', () => ({
  useSignupTimeseries: () => ({ data: undefined, isLoading: true, isError: false }),
}));
vi.mock('../Signups/SignupChart', () => ({ SignupChart: () => null }));

const theme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => <CssVarsProvider theme={theme}>{children}</CssVarsProvider>;
const pending = { data: undefined, isLoading: true, isError: false, refetch: vi.fn() };

const FULL_ADMIN = { id: 'a1', isAdmin: true };
const SUPPORT_READER = { id: 'd1', isAdmin: false, adminPermissions: ['support:read'] };

function renderCards(onNavigate = vi.fn()) {
  render(
    <Wrapper>
      <PlatformHealthCard range="7d" spend={pending} onNavigate={onNavigate} />
      <RevenueMovementCard range="7d" revenue={pending} onNavigate={onNavigate} />
      <NewSignupsTile onReview={() => onNavigate(AdminTab.Users)} />
    </Wrapper>
  );
  return onNavigate;
}

describe('dashboard links for a delegated admin', () => {
  beforeEach(() => {
    user.current = FULL_ADMIN;
  });

  it('disables links into System health and Users for a support reader, and keeps Revenue', () => {
    user.current = SUPPORT_READER;
    const onNavigate = renderCards();

    expect(screen.getByRole('button', { name: 'Open System health' })).toBeDisabled();
    expect(screen.getByTestId('admin-dashboard-health-blocked-action')).toBeInTheDocument();
    expect(screen.getByTestId('admin-dashboard-signups-review-btn')).toBeDisabled();
    expect(screen.getByTestId('admin-dashboard-signups-review-blocked')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open Revenue' }));
    expect(onNavigate).toHaveBeenCalledWith(AdminTab.Revenue);
    expect(screen.queryByTestId('admin-dashboard-revenue-blocked-action')).toBeNull();
  });

  it('keeps every link open for a full admin', () => {
    const onNavigate = renderCards();

    fireEvent.click(screen.getByRole('button', { name: 'Open System health' }));
    fireEvent.click(screen.getByTestId('admin-dashboard-signups-review-btn'));
    expect(onNavigate).toHaveBeenCalledWith(AdminTab.SystemHealth);
    expect(onNavigate).toHaveBeenCalledWith(AdminTab.Users);
    expect(screen.queryByTestId('admin-dashboard-health-blocked-action')).toBeNull();
  });
});
