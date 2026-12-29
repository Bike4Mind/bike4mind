import { render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { AdminUsersListRow } from '@bike4mind/server-utils/app/utils/adminUsersFilter';
import { getThemeConfig } from '@client/app/utils/themes';
import { signupVerdictDisplay, usersColumns } from './usersColumns';

const theme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => <CssVarsProvider theme={theme}>{children}</CssVarsProvider>;

describe('signupVerdictDisplay', () => {
  it('warns on a suspected account and names every signal', () => {
    expect(
      signupVerdictDisplay({ suspected: true, tooNew: false, signals: ['signupSpike', 'aliasedEmail'] }, '7d')
    ).toEqual({
      label: 'Suspected',
      tone: 'warn',
      title: 'Signup chart, last 7 days: Signup spike, Aliased address.',
    });
  });

  it('keeps a likely-legit account neutral and still shows a lone weak signal', () => {
    expect(
      signupVerdictDisplay({ suspected: false, tooNew: false, signals: ['datacenterNetwork'] }, '24h')
    ).toMatchObject({
      label: 'Likely legit',
      tone: 'neutral',
      title: 'Signup chart, last 24 hours: one weak signal, Datacenter network.',
    });
    expect(signupVerdictDisplay({ suspected: false, tooNew: false, signals: [] }, '24h')?.title).toBe(
      'Signup chart, last 24 hours: no suspected-signup signals.'
    );
  });

  it('does not call an account under 24 hours old likely legit', () => {
    expect(signupVerdictDisplay({ suspected: false, tooNew: true, signals: ['earlyApiKey'] }, '7d')).toEqual({
      label: 'Too new to tell',
      tone: 'neutral',
      title: 'Signup chart, last 7 days: under 24 hours old. So far: one weak signal, API key within 24h.',
    });
    expect(signupVerdictDisplay({ suspected: false, tooNew: true, signals: [] }, '7d')?.title).toBe(
      'Signup chart, last 7 days: under 24 hours old. So far: no suspected-signup signals.'
    );
  });

  it('shows nothing for an account the chart did not classify, or before verdicts load', () => {
    expect(signupVerdictDisplay(null, '7d')).toBeUndefined();
    expect(signupVerdictDisplay(undefined, '7d')).toBeUndefined();
  });
});

describe('Verdict column', () => {
  const row = { id: 'u1' } as AdminUsersListRow;
  const renderVerdict = (verdicts?: Parameters<typeof usersColumns>[0]['verdict']['verdicts'], loading = false) => {
    const column = usersColumns({ now: new Date(), maxSpend: 0, verdict: { range: '7d', verdicts, loading } }).find(
      candidate => candidate.id === 'verdict'
    );
    render(<>{column?.render(row)}</>, { wrapper: Wrapper });
  };

  it('renders the verdict chip with its reasons on hover', () => {
    renderVerdict({ u1: { suspected: true, tooNew: false, signals: ['wafBotSignal'] } });
    const chip = screen.getByTestId('admin-users-verdict-u1');
    expect(chip.textContent).toBe('Suspected');
    const reachable = chip.closest('[tabindex="0"]');
    expect(reachable?.getAttribute('aria-label')).toBe('Suspected. Signup chart, last 7 days: Bot traffic.');
  });

  it('shows a skeleton while the verdicts load', () => {
    renderVerdict(undefined, true);
    expect(screen.getByTestId('admin-users-verdict-loading-u1')).toBeTruthy();
  });

  it('falls back to a dash when there is no verdict to show', () => {
    renderVerdict(undefined);
    expect(screen.queryByTestId('admin-users-verdict-u1')).toBeNull();
    expect(screen.getByLabelText('None')).toBeTruthy();
  });
});

describe('Plan column', () => {
  const planColumn = () =>
    usersColumns({ now: new Date(), maxSpend: 0, verdict: { range: '7d', loading: false } }).find(
      candidate => candidate.id === 'plan'
    );
  const renderPlan = (row: Partial<AdminUsersListRow>) =>
    render(<>{planColumn()?.render({ id: 'u1', ...row } as AdminUsersListRow)}</>, { wrapper: Wrapper });

  it.each([
    ['paid', 'Paid'],
    ['comped', 'Comped'],
    ['free', 'Free'],
  ] as const)('labels a %s plan %s', (plan, label) => {
    renderPlan({ plan });
    expect(screen.getByTestId('admin-users-plan-u1').textContent).toBe(label);
  });

  it('reads the subscription plan, not the legacy level', () => {
    renderPlan({ plan: 'free', level: 'PaidUser' });
    expect(screen.getByTestId('admin-users-plan-u1').textContent).toBe('Free');
  });

  it('shows a dash when the plan could not be read', () => {
    const { container } = renderPlan({ plan: null });
    expect(container.textContent).toBe('\u2014');
  });

  it('defines the plans in the header help', () => {
    const help = planColumn()?.help;
    expect(help).toContain('owns, belongs to or manages');
    expect(help).toContain('Revenue counts subscriptions; this counts people');
    expect(help).toContain('Comped: an active admin grant');
  });
});

describe('Clients column', () => {
  const renderClients = (row: Partial<AdminUsersListRow>) => {
    const column = usersColumns({ now: new Date(), maxSpend: 0, verdict: { range: '7d', loading: false } }).find(
      candidate => candidate.id === 'clients'
    );
    return render(<>{column?.render({ id: 'u1', ...row } as AdminUsersListRow)}</>, { wrapper: Wrapper });
  };

  it('names the clients seen, in a fixed order', () => {
    const seen = { firstSeenAt: new Date(), lastSeenAt: new Date() };
    const { container } = renderClients({
      clientUsage: { cli: seen, web: seen, desktop: { ...seen, version: '1.4.2' } },
    });
    expect(container.textContent).toBe('Web \u00b7 Desktop \u00b7 CLI');
  });

  it('shows a dash when no client has been recorded', () => {
    const { container } = renderClients({});
    expect(container.textContent).toBe('\u2014');
  });
});
