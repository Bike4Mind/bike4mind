import type { ReactNode } from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import type { AnalyticsByCountry } from '@client/app/utils/analyticsByCountry';
import { WhereUsersAreCard } from './WhereUsersAreCard';

const navigate = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));
vi.mock('../Analytics/ByCountry/CountryMap', () => ({
  CountryMap: ({ testId }: { testId: string }) => <div data-testid={testId} />,
}));

const theme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => <CssVarsProvider theme={theme}>{children}</CssVarsProvider>;

const data = (patch: Partial<AnalyticsByCountry> = {}): AnalyticsByCountry => ({
  window: {
    range: '7d',
    from: '2026-06-09',
    to: '2026-06-15',
    today: '2026-06-15',
    partialDay: '2026-06-15',
    completeDays: 6,
    previous: { from: '2026-06-03', to: '2026-06-08' },
    bucket: 'day',
  },
  measure: 'active',
  signupsMode: 'legit',
  asOfDay: '2026-06-14',
  total: 20,
  previousTotal: 15,
  countries: ['US', 'IN', 'GB', 'JP', 'DE', 'BR'].map((country, index) => ({
    country,
    value: 6 - index,
    previous: 4,
    share: ((6 - index) / 20) * 100,
  })),
  unknown: { country: 'unknown', value: 1, previous: 1, share: 5 },
  knownShare: 0.95,
  missingDays: [],
  lastUpdated: null,
  ...patch,
});

const query = (value: AnalyticsByCountry | undefined, patch = {}) => ({
  data: value,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
  ...patch,
});

describe('WhereUsersAreCard', () => {
  beforeEach(() => navigate.mockReset());

  it('lists the top five countries with their change, the map and the unknown share', () => {
    render(<WhereUsersAreCard byCountry={query(data())} range="7d" />, { wrapper: Wrapper });
    const table = screen.getByTestId('admin-dashboard-countries-table');
    expect(within(table).getByText('United States')).toBeInTheDocument();
    expect(within(table).getByText('Germany')).toBeInTheDocument();
    expect(within(table).queryByText('Brazil')).not.toBeInTheDocument();
    expect(within(table).getByText('+2')).toBeInTheDocument();
    expect(screen.getByTestId('admin-dashboard-countries-map')).toBeInTheDocument();
    expect(screen.getByTestId('admin-dashboard-countries-unknown')).toHaveTextContent('Unknown: 5.0% of 20');
  });

  it('drops the map when under 30% of users have a known country', () => {
    render(<WhereUsersAreCard byCountry={query(data({ knownShare: 0.2 }))} range="7d" />, { wrapper: Wrapper });
    expect(screen.queryByTestId('admin-dashboard-countries-map')).not.toBeInTheDocument();
    expect(screen.getByTestId('admin-dashboard-countries-no-map')).toBeInTheDocument();
    expect(screen.getByTestId('admin-dashboard-countries-table')).toBeInTheDocument();
  });

  it('says so when the range has no country counts yet', () => {
    render(<WhereUsersAreCard byCountry={query(data({ total: null, countries: [] }))} range="7d" />, {
      wrapper: Wrapper,
    });
    expect(screen.getByTestId('admin-dashboard-countries-missing')).toBeInTheDocument();
  });

  it('opens Analytics at the By country section with the Dashboard range', () => {
    render(<WhereUsersAreCard byCountry={query(data())} range="28d" />, { wrapper: Wrapper });
    fireEvent.click(screen.getByTestId('admin-dashboard-countries-see-all-btn'));
    const [{ to, search, hash }] = navigate.mock.lastCall as [
      { to: string; search: (previous: Record<string, unknown>) => Record<string, unknown>; hash: string },
    ];
    expect(to).toBe('/admin');
    expect(hash).toBe('by-country');
    expect(search({ tab: 'dashboard' })).toMatchObject({ tab: 'analytics', range: '28d' });
  });

  it('opens Users filtered to a country from its row', () => {
    render(<WhereUsersAreCard byCountry={query(data())} range="7d" />, { wrapper: Wrapper });
    const [firstRow] = screen.getAllByTestId(/^admin-dashboard-countries-row-/);
    fireEvent.click(firstRow);
    const [{ to, search }] = navigate.mock.lastCall as [
      { to: string; search: (previous: Record<string, unknown>) => Record<string, unknown> },
    ];
    expect(to).toBe('/admin');
    expect(search({ tab: 'dashboard' })).toMatchObject({
      tab: 'users',
      country: firstRow.dataset.testid?.replace('admin-dashboard-countries-row-', ''),
    });
  });
});
