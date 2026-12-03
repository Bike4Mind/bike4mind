import { fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';

const { user } = vi.hoisted(() => ({ user: { current: { isAdmin: true } as Record<string, unknown> } }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: user.current }) }));

import { CreditsSection } from './UsageSections';

const theme = extendTheme({ ...getThemeConfig() });
const renderSection = (onOpenCredits = vi.fn()) => {
  render(
    <CssVarsProvider theme={theme}>
      <CreditsSection data={undefined} loading={false} error={false} onRetry={vi.fn()} onOpenCredits={onOpenCredits} />
    </CssVarsProvider>
  );
  return onOpenCredits;
};

describe('CreditsSection', () => {
  beforeEach(() => {
    user.current = { isAdmin: true };
  });

  it('opens the Credits tab for a full admin', () => {
    const onOpenCredits = renderSection();
    expect(screen.queryByTestId('analytics-credits-open-blocked-action')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('analytics-credits-open-btn'));
    expect(onOpenCredits).toHaveBeenCalledOnce();
  });

  it('opens the Credits tab for a support:read delegate', () => {
    user.current = { isAdmin: false, adminPermissions: ['support:read'] };
    const onOpenCredits = renderSection();
    fireEvent.click(screen.getByTestId('analytics-credits-open-btn'));
    expect(onOpenCredits).toHaveBeenCalled();
    expect(screen.queryByTestId('analytics-credits-open-blocked-action')).toBeNull();
  });

  it('disables Open in Credits for a delegate who cannot open it and says why', async () => {
    user.current = { isAdmin: false, adminPermissions: ['users:moderate'] };
    const onOpenCredits = renderSection();
    expect(screen.getByTestId('analytics-credits-open-btn')).toBeDisabled();
    const blocked = screen.getByTestId('analytics-credits-open-blocked-action');
    fireEvent.click(blocked);
    expect(onOpenCredits).not.toHaveBeenCalled();
    fireEvent.mouseOver(blocked);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Only full administrators can open this page');
  });
});
