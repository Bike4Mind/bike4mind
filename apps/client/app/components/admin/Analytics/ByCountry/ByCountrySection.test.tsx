import type { ReactNode } from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import type { AnalyticsByCountry } from '@client/app/utils/analyticsByCountry';
import { ByCountrySection } from './ByCountrySection';

vi.mock('./CountryMap', () => ({
  CountryMap: ({ values, testId }: { values: Record<string, number>; testId: string }) => (
    <div data-testid={testId}>{JSON.stringify(values)}</div>
  ),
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
  total: 10,
  previousTotal: 5,
  countries: [
    { country: 'JP', value: 6, previous: 4, share: 60 },
    { country: 'US', value: 2, previous: 0, share: 20 },
  ],
  unknown: { country: 'unknown', value: 2, previous: 1, share: 20 },
  knownShare: 0.8,
  missingDays: [],
  lastUpdated: '2026-06-15T04:10:00.000Z',
  ...patch,
});

const renderSection = (props: Partial<Parameters<typeof ByCountrySection>[0]> = {}) => {
  const onMeasureChange = vi.fn();
  render(
    <ByCountrySection
      data={data()}
      loading={false}
      error={false}
      measure="active"
      onMeasureChange={onMeasureChange}
      onRetry={vi.fn()}
      {...props}
    />,
    { wrapper: Wrapper }
  );
  return { onMeasureChange };
};

describe('ByCountrySection', () => {
  it('lists countries with change and share, and always the Unknown row', () => {
    renderSection();
    const jp = screen.getByTestId('analytics-by-country-row-JP');
    expect(within(jp).getByText('Japan')).toBeInTheDocument();
    expect(within(jp).getByText('+2')).toBeInTheDocument();
    expect(within(jp).getByText('60.0%')).toBeInTheDocument();
    const unknown = screen.getByTestId('analytics-by-country-row-unknown');
    expect(within(unknown).getByText('Unknown')).toBeInTheDocument();
    expect(within(unknown).getByText('20.0%')).toBeInTheDocument();
    // The map is shaded by known countries only.
    expect(screen.getByTestId('analytics-by-country-map')).toHaveTextContent('{"JP":6,"US":2}');
    expect(screen.getByText(/Japan leads with 60.0% of 10 active users/)).toBeInTheDocument();
  });

  it('keeps the Unknown row at zero', () => {
    renderSection({ data: data({ unknown: { country: 'unknown', value: 0, previous: 0, share: 0 } }) });
    expect(within(screen.getByTestId('analytics-by-country-row-unknown')).getByText('0.0%')).toBeInTheDocument();
  });

  it('switches the measure', () => {
    const { onMeasureChange } = renderSection();
    fireEvent.click(screen.getByTestId('analytics-by-country-measure-signups'));
    expect(onMeasureChange).toHaveBeenCalledWith('signups');
  });

  it('opens the users of a country, Unknown included, from its row', () => {
    const onSelectCountry = vi.fn();
    renderSection({ onSelectCountry });
    fireEvent.click(screen.getByTestId('analytics-by-country-row-JP'));
    fireEvent.click(screen.getByTestId('analytics-by-country-row-unknown'));
    expect(onSelectCountry.mock.calls).toEqual([['JP'], ['unknown']]);
  });

  it('dates a paying customers split by its snapshot', () => {
    renderSection({ measure: 'paying', data: data({ measure: 'paying', asOfDay: '2026-06-13' }) });
    expect(screen.getByText(/of 10 paying customers \(as of /)).toBeInTheDocument();
  });

  it('says the counts are missing instead of drawing zeros', () => {
    renderSection({ data: data({ total: null, countries: [], missingDays: ['2026-06-14'] }) });
    expect(screen.getByText('No country counts for this range yet')).toBeInTheDocument();
    expect(screen.queryByTestId('analytics-by-country-table')).not.toBeInTheDocument();
  });

  it('does not call a complete Active users split partial when earlier days lack country counts', () => {
    // Active users reads only asOfDay, so earlier days without counts do not change its total.
    renderSection({ data: data({ missingDays: ['2026-06-10', '2026-06-11'] }) });
    expect(screen.getByTestId('analytics-by-country-table')).toBeInTheDocument();
    expect(screen.queryByText(/cannot be shown in full/)).not.toBeInTheDocument();
  });
});
