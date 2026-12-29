import { cloneElement, type ReactElement, type ReactNode } from 'react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ExploreUsage } from '@client/app/utils/analyticsExplore';

const media = vi.hoisted(() => ({ phone: false }));
vi.mock('@mui/system', async importOriginal => ({
  ...(await importOriginal<typeof import('@mui/system')>()),
  useMediaQuery: () => media.phone,
}));
vi.mock('recharts', async importOriginal => ({
  ...(await importOriginal<typeof import('recharts')>()),
  ResponsiveContainer: ({ children }: { children: ReactElement }) =>
    cloneElement(children, { width: 600, height: 260 } as Record<string, unknown>),
}));

import { ExploreSection, ExploreWeekTooltip } from './ExploreSection';

const theme = extendTheme({ ...getThemeConfig() });
const Wrapper = ({ children }: { children: ReactNode }) => <CssVarsProvider theme={theme}>{children}</CssVarsProvider>;

const signedOut = (patch: Partial<ExploreUsage['signedOut']> = {}): ExploreUsage['signedOut'] => ({
  open: false,
  hasTotals: false,
  recordingStarted: null,
  reachesBeforeRecording: false,
  visits: { value: null, previous: null },
  pageOpens: { value: null, previous: null },
  signUpClicks: { value: null, previous: null },
  ...patch,
});

const usage = (patch: Partial<ExploreUsage> = {}, signedIn: Partial<ExploreUsage['signedIn']> = {}): ExploreUsage => ({
  accounts: 'external',
  recordingStarted: '2027-01-04',
  reachesBeforeRecording: false,
  hasActivity: true,
  weeks: [
    { start: '2027-03-15', people: null, partial: false },
    { start: '2027-03-22', people: 17, partial: false },
    { start: '2027-03-29', people: 1, partial: true },
  ],
  signedIn: {
    visitors: { value: 80, previous: 64 },
    openers: { value: 38, previous: 29 },
    cameBack: { value: 31, previous: 27, hasFullWeeks: true },
    pagesAdded: { value: 14, previous: 0, owners: 9 },
    pagesRemoved: { value: 1, previous: 2, owners: 1 },
    openedWithin7Days: { value: 71.4, previous: 58, tooNew: 3 },
    emptySearches: { value: 12, previous: 18 },
    suggestions: {
      shown: { value: 25, previous: 20 },
      reviewed: { value: 10, previous: 8 },
      published: { value: 4, previous: 2 },
      dismissed: { value: 6, previous: 6 },
    },
    ...signedIn,
  },
  signedOut: signedOut(),
  ...patch,
});

const renderSection = (props: Partial<Parameters<typeof ExploreSection>[0]> = {}, phone = false) => {
  media.phone = phone;
  const onRetry = vi.fn();
  const onShowDefaultRange = vi.fn();
  render(
    <ExploreSection
      data={usage()}
      loading={false}
      error={false}
      onRetry={onRetry}
      onShowDefaultRange={onShowDefaultRange}
      {...props}
    />,
    { wrapper: Wrapper }
  );
  return { onRetry, onShowDefaultRange };
};
const cellsOf = (testId: string) =>
  within(screen.getByTestId(testId))
    .getAllByRole('row')
    .map(row => [...row.querySelectorAll('th, td')].map(cell => cell.textContent));

describe('ExploreSection', () => {
  it('leads with the main number and lists every signed-in measure with its change', () => {
    renderSection();
    const caption = "38 people opened someone else's page from Explore, up from 29. Bars are ISO weeks (Monday, UTC).";
    expect(screen.getByTestId('analytics-explore-caption')).toHaveTextContent(caption);
    expect(screen.getByTestId('analytics-explore-chart')).toHaveAttribute(
      'aria-label',
      expect.stringContaining(caption)
    );
    expect(cellsOf('analytics-explore-signed-in-table')).toEqual([
      ['Measure', 'This period', 'Previous', 'Change'],
      ['People who visited Explore', '80', '64', '+25%'],
      ["People who opened someone else's page", '38', '29', '+31%'],
      ['Came back the next week', '31%', '27%', '+4 pts'],
      ['Pages added to ExploreBy 9 people', '14', '0', '-'],
      ['Pages removed from ExploreBy 1 person', '1', '2', '-50%'],
      ['New pages opened within 7 days3 pages are too new to judge', '71%', '58%', '+13 pts'],
      ['Searches with no results', '12%', '18%', '-6 pts'],
      ['People shown a "Ready to share?" suggestion', '25', '20', '+25%'],
      ['People who opened a suggestion to review it', '10', '8', '+25%'],
      ['Suggested artifacts published', '4', '2', '+100%'],
      ['Suggestions dismissed', '6', '6', '0%'],
    ]);
    expect(screen.getByTestId('analytics-explore-signed-out-off')).toHaveTextContent(
      'Only signed-in people can open Explore, so there is nothing to count yet.'
    );
    expect(screen.queryByTestId('analytics-explore-recording-started')).not.toBeInTheDocument();
  });

  it.each([
    [{ value: 20, previous: 29 }, "20 people opened someone else's page from Explore, down from 29."],
    [{ value: 1, previous: 1 }, "1 person opened someone else's page from Explore, the same as before."],
    [{ value: 3, previous: null }, "3 people opened someone else's page from Explore. Bars"],
  ])('words the caption for %o', (openers, expected) => {
    renderSection({ data: usage({}, { openers }) });
    expect(screen.getByTestId('analytics-explore-caption')).toHaveTextContent(expected);
  });

  it('swaps only the chart for the weekly table, and never shows an unrecorded week as 0', () => {
    renderSection();
    fireEvent.click(screen.getByTestId('analytics-explore-table-toggle-btn'));
    expect(screen.queryByTestId('analytics-explore-chart')).not.toBeInTheDocument();
    expect(cellsOf('analytics-explore-weeks-table')).toEqual([
      ['Week of', 'People'],
      ['Mar 15', '-'],
      ['Mar 22', '17'],
      ['Mar 29 (so far)', '1'],
    ]);
    expect(screen.getByTestId('analytics-explore-signed-in-table')).toBeInTheDocument();
  });

  it('says when recording started and what is still unknown', () => {
    renderSection({
      data: usage(
        { reachesBeforeRecording: true },
        { cameBack: { value: null, previous: null, hasFullWeeks: false }, openers: { value: 3, previous: null } }
      ),
    });
    expect(screen.getByTestId('analytics-explore-recording-started')).toHaveTextContent(
      'Recording started Jan 4, 2027. Earlier days are not counted.'
    );
    expect(cellsOf('analytics-explore-signed-in-table')).toContainEqual([
      'Came back the next weekNeeds two full weeks',
      '-',
      '-',
      '-',
    ]);
  });

  it('shows the signed-out totals once visitors may browse, with the day counting started', () => {
    renderSection({
      data: usage({
        signedOut: signedOut({
          open: true,
          hasTotals: true,
          recordingStarted: '2027-03-10',
          reachesBeforeRecording: true,
          visits: { value: 412, previous: null },
          pageOpens: { value: 167, previous: null },
          signUpClicks: { value: 0, previous: null },
        }),
      }),
    });
    expect(cellsOf('analytics-explore-signed-out-table')).toEqual([
      ['Measure', 'This period', 'Previous', 'Change'],
      ['Visits', '412', '-', '-'],
      ['Page opens', '167', '-', '-'],
      ['Sign up clicks', '0', '-', '-'],
    ]);
    expect(screen.getByTestId('analytics-explore-signed-out-note')).toHaveTextContent(
      'Visits, not people: signed-out visitors are counted but never identified. The Accounts filter does not apply here.'
    );
    expect(screen.getByTestId('analytics-explore-signed-out-recording-started')).toHaveTextContent(
      'Recording started Mar 10, 2027. Earlier days are not counted.'
    );
    expect(screen.queryByTestId('analytics-explore-recording-started')).not.toBeInTheDocument();
    expect(screen.queryByTestId('analytics-explore-signed-out-off')).not.toBeInTheDocument();
  });

  it.each([
    ['open with nothing counted yet', { open: true }],
    ['closed again after counting', { hasTotals: true }],
  ])('shows the signed-out table while public Explore is %s', (_state, patch) => {
    renderSection({ data: usage({ signedOut: signedOut(patch) }) });
    expect(cellsOf('analytics-explore-signed-out-table')).toContainEqual(['Visits', '-', '-', '-']);
    expect(screen.queryByTestId('analytics-explore-signed-out-off')).not.toBeInTheDocument();
  });

  it('does not ask for more weeks when the full weeks had no visitors', () => {
    renderSection({ data: usage({}, { cameBack: { value: null, previous: null, hasFullWeeks: true } }) });
    expect(cellsOf('analytics-explore-signed-in-table')).toContainEqual(['Came back the next week', '-', '-', '-']);
  });

  it('drops the Previous column on a phone', () => {
    renderSection({}, true);
    expect(cellsOf('analytics-explore-signed-in-table')[0]).toEqual(['Measure', 'This period', 'Change']);
  });

  it('shows the empty and error states with their actions', () => {
    const { onShowDefaultRange } = renderSection({ data: usage({ hasActivity: false }) });
    expect(screen.getByText('No activity in this range')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('analytics-explore-show-90d-btn'));
    expect(onShowDefaultRange).toHaveBeenCalled();
  });

  it('names Explore in the error', () => {
    const { onRetry } = renderSection({ data: undefined, error: true });
    expect(screen.getByText('Could not load Explore.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalled();
  });

  it('marks the current week in the tooltip', () => {
    const week = { start: '2027-03-29', people: 6, partial: true };
    render(<ExploreWeekTooltip active payload={[{ payload: week }]} />, { wrapper: Wrapper });
    expect(screen.getByTestId('analytics-explore-tooltip')).toHaveTextContent('Week of Mar 29: 6 people so far');
  });
});
