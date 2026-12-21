import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { QaTestWrapper } from './testTheme';
import StatusSummary, { formatPercent, productLabel, productTitle } from './StatusSummary';
import type { QaSummary } from '@client/app/hooks/data/qaStatus';

const SUMMARY: QaSummary = {
  from: '2026-09-21T12:00:00.000Z',
  to: '2026-09-28T12:00:00.000Z',
  truncated: false,
  products: [
    {
      product: 'product-a',
      e2e: { runs: 13, cleanRuns: 7, passed: 988, tests: 1000, passRate: 0.988 },
      latency: { runs: 13, passedRuns: 10, checks: 104, checksWithinLimit: 102, checkRate: 102 / 104 },
    },
    { product: 'product-b', e2e: { runs: 1, cleanRuns: 1, passed: 10, tests: 10, passRate: 1 }, latency: null },
  ],
};

describe('formatPercent', () => {
  it('rounds to one decimal and shows a dash for no data', () => {
    expect(formatPercent(0.98765)).toBe('98.8%');
    expect(formatPercent(1)).toBe('100.0%');
    expect(formatPercent(null)).toBe('-');
    expect(formatPercent(1999 / 2000)).toBe('99.9%');
    expect(formatPercent(0.99949)).toBe('99.9%');
  });
});

describe('productTitle', () => {
  it('raises only the first letter', () => {
    expect(productTitle('product-a')).toBe('Product-a');
    expect(productTitle('b4m')).toBe('B4m');
  });
});

describe('productLabel', () => {
  it('uses the team short names and falls back to the title', () => {
    expect(productLabel('bike4mind')).toBe('B4M');
    expect(productLabel('feq')).toBe('FEQ');
    expect(productLabel('product-a')).toBe('Product-a');
  });
});

describe('StatusSummary', () => {
  const RANGE = { from: '2026-11-10', to: '2026-11-16' };

  it('shows one E2E card totalled across products, with a bar per product', () => {
    render(<StatusSummary summary={SUMMARY} range={RANGE} branch="main" />, { wrapper: QaTestWrapper });
    const card = screen.getByTestId('qa-summary-e2e');
    // (988 + 10) / (1000 + 10)
    expect(card).toHaveTextContent('E2E passing rate');
    expect(card).toHaveTextContent('98.8%');
    expect(card).toHaveTextContent('across every E2E suite (998 of 1,010)');
    expect(card).toHaveTextContent('On target');
    const rows = within(card).getAllByTestId('qa-summary-suite');
    expect(rows.map(r => r.textContent)).toEqual([
      'Product-a98.8%988 of 1,000 tests run passed',
      'Product-b100.0%10 of 10 tests run passed',
    ]);
    expect(screen.queryAllByRole('heading')).toEqual([]);
    expect(screen.getByTestId('qa-summary')).toHaveTextContent(
      'Scheduled runs summary7 days (Nov 10 - Nov 16) . branch main . all envs . all products'
    );
  });

  it('shows one latency card with checks in time and the runs that passed per product', () => {
    render(<StatusSummary summary={SUMMARY} range={RANGE} branch="main" />, { wrapper: QaTestWrapper });
    const card = screen.getByTestId('qa-summary-latency');
    expect(card).toHaveTextContent('98.1%');
    expect(card).toHaveTextContent('across every latency suite (102 of 104)');
    expect(card).toHaveTextContent('so 10 of 13 Product-a runs passed.');
    expect(within(card).getAllByTestId('qa-summary-suite')).toHaveLength(1);
  });

  it('marks a rate under the target and says when a kind has no runs', () => {
    const summary: QaSummary = {
      ...SUMMARY,
      products: [
        { product: 'product-a', e2e: { runs: 2, cleanRuns: 1, passed: 90, tests: 100, passRate: 0.9 }, latency: null },
      ],
    };
    render(<StatusSummary summary={summary} range={RANGE} branch="main" />, { wrapper: QaTestWrapper });
    expect(screen.getByTestId('qa-summary-e2e')).toHaveTextContent('Below target');
    expect(screen.getByTestId('qa-summary-latency')).toHaveTextContent('-No scheduled latency runs in this range.');
    expect(within(screen.getByTestId('qa-summary-latency')).queryByTestId('qa-summary-target')).toBeNull();
  });

  it('colors and orders each product by its place among every known product', () => {
    const rows = (order?: string[]) => {
      const { unmount } = render(<StatusSummary summary={SUMMARY} range={RANGE} branch="main" colorOrder={order} />, {
        wrapper: QaTestWrapper,
      });
      const e2e = screen.getByTestId('qa-summary-e2e');
      const out = within(e2e)
        .getAllByTestId('qa-summary-suite')
        .map(r => [
          r.textContent?.slice(0, 9),
          getComputedStyle(within(r).getByTestId('qa-summary-swatch')).backgroundColor,
        ]);
      unmount();
      return out;
    };
    const byName = rows();
    expect(new Set(byName.map(([, c]) => c)).size).toBe(2);
    // The known order puts product-b first and gives it the first color.
    expect(rows(['product-b', 'product-a'])).toEqual([
      ['Product-b', byName[0][1]],
      ['Product-a', byName[1][1]],
    ]);
  });

  it('keeps a product beyond the capped facet list the same color when the visible range changes', () => {
    const colorOrder = Array.from({ length: 200 }, (_, index) => `product-${String(index).padStart(3, '0')}`);
    const known = { ...SUMMARY.products[0], product: 'product-000' };
    const beyondFacets = { ...SUMMARY.products[1], product: 'product-200' };
    const swatch = () =>
      getComputedStyle(
        within(screen.getByTestId('qa-summary-e2e')).getAllByTestId('qa-summary-swatch').at(-1) as HTMLElement
      ).backgroundColor;
    const { rerender } = render(
      <StatusSummary
        summary={{ ...SUMMARY, products: [known, beyondFacets] }}
        range={RANGE}
        branch="main"
        colorOrder={colorOrder}
      />,
      { wrapper: QaTestWrapper }
    );
    const before = swatch();
    rerender(
      <StatusSummary
        summary={{ ...SUMMARY, products: [beyondFacets] }}
        range={RANGE}
        branch="main"
        colorOrder={colorOrder}
      />
    );
    expect(swatch()).toBe(before);
  });

  it('names the env filter, warns when truncated, and says when the range is empty', () => {
    render(
      <StatusSummary
        summary={{ ...SUMMARY, products: [], truncated: true }}
        range={{ from: '2026-11-16', to: '2026-11-16' }}
        branch="main"
        env="staging"
      />,
      { wrapper: QaTestWrapper }
    );
    expect(screen.getByTestId('qa-summary')).toHaveTextContent('1 day (Nov 16) . branch main');
    expect(screen.getByTestId('qa-summary')).toHaveTextContent('staging . all products');
    expect(screen.getByTestId('qa-summary')).toHaveTextContent('oldest were left out');
    expect(screen.getByTestId('qa-summary-empty')).toHaveTextContent('No scheduled runs in this range.');
  });
});
