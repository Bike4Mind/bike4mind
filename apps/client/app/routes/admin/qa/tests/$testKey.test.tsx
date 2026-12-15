import { forwardRef, type AnchorHTMLAttributes, type ComponentType, type RefAttributes } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QaTestWrapper } from '@client/app/components/QaStatus/testTheme';
import type { QaStatusSearch } from '@client/app/hooks/data/qaStatus';

let search: QaStatusSearch = {};
vi.mock('@client/app/router', () => ({
  qaTestRoute: { useParams: () => ({ testKey: 'Core > logs in' }), useSearch: () => search },
}));
vi.mock('@client/app/hooks/useDocumentTitle', () => ({ useDocumentTitle: vi.fn() }));
// createLink renders a plain anchor whose href shows the search it was given.
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  createLink: (
    Component: ComponentType<AnchorHTMLAttributes<HTMLAnchorElement> & RefAttributes<HTMLAnchorElement>>
  ) => {
    const StubLink = forwardRef<
      HTMLAnchorElement,
      { to: string; search?: Record<string, string> } & Record<string, unknown>
    >(({ to, search: linkSearch, ...rest }, ref) => {
      const query = new URLSearchParams(linkSearch).toString();
      return <Component ref={ref} href={query ? `${to}?${query}` : to} {...rest} />;
    });
    StubLink.displayName = 'StubLink';
    return StubLink;
  },
}));
vi.mock('@client/app/hooks/data/qaStatus', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/hooks/data/qaStatus')>()),
  useQaTestHistory: () => ({ data: undefined, isLoading: false, isError: true }),
}));

import QaTestPage from './$testKey';

beforeEach(() => {
  search = {};
});

describe('QaTestPage', () => {
  it('links back to the status page with the filters it was opened from', () => {
    search = {
      product: 'product-a',
      env: 'staging',
      trigger: 'Run via Schedule',
      from: '2026-12-10',
      to: '2026-12-13',
    };
    render(<QaTestPage />, { wrapper: QaTestWrapper });
    const href = screen.getByTestId('qa-back-to-status-link').getAttribute('href') ?? '';
    const [path, query] = href.split('?');
    expect(path).toBe('/admin/qa');
    expect(Object.fromEntries(new URLSearchParams(query))).toEqual(search);
  });

  it('links back to the default status page on a direct visit', () => {
    render(<QaTestPage />, { wrapper: QaTestWrapper });
    expect(screen.getByTestId('qa-back-to-status-link')).toHaveAttribute('href', '/admin/qa');
  });
});
