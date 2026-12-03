import type { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
// The link needs a router context these tests do not mount; its own behaviour is tested with the lake page.
vi.mock('@client/app/components/DataLakeWizard/lakePage/OpenLakePageLink', () => ({
  default: ({ testId }: { testId: string }) => <a data-testid={testId}>Open page</a>,
}));
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { BrowsePublicDataLakesResult } from '@bike4mind/common';
import DataLakeDiscoverPanel from './DataLakeDiscoverPanel';

// The browse hook is the unit under test's only data dependency - drive it directly.
const useBrowsePublicDataLakes = vi.fn();
const followMutate = vi.fn();
const unfollowMutate = vi.fn();
vi.mock('@client/app/hooks/data/dataLakes', () => ({
  useBrowsePublicDataLakes: (...args: unknown[]) => useBrowsePublicDataLakes(...args),
  useFollowDataLake: () => ({ mutate: followMutate, isPending: false }),
  useUnfollowDataLake: () => ({ mutate: unfollowMutate, isPending: false }),
}));

const followEnabled = vi.fn(() => false);
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useFeatureFlags: (features: string[]) =>
    Object.fromEntries(features.map(f => [f, f === 'EnableLakeFollow' ? followEnabled() : false])),
}));

// Collapse the debounce so a keystroke reaches the hook synchronously (no fake timers).
vi.mock('@client/app/hooks/useDebouncedValue', async () => {
  const { useState } = await vi.importActual<typeof import('react')>('react');
  return {
    useDebounceValue: (initial: string) => {
      const [value, setValue] = useState(initial);
      return { value, debouncedValue: value, setValue };
    },
  };
});

// The read-only viewer pulls a heavy import chain (file hooks, markdown, etc.) irrelevant here.
vi.mock('./DataLakeViewer', () => ({
  default: ({ dataLakeName }: { dataLakeName: string }) => <div data-testid="mock-viewer">{dataLakeName}</div>,
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);

const fetchNextPage = vi.fn();

const page = (overrides: Partial<BrowsePublicDataLakesResult> = {}): BrowsePublicDataLakesResult => ({
  data: [
    {
      id: 'lk1',
      slug: 'sales',
      name: 'Sales Intelligence',
      description: 'Quarterly decks and notes',
      fileTagPrefix: 'sales:',
      ownerDisplayName: 'Ada Owner',
      fileCount: 12,
      totalSizeBytes: 1024,
      isOwn: false,
      canManage: false,
      lastUpdatedAt: '2026-03-04T12:00:00.000Z',
      trustedSites: ['example.org', 'docs.example.com'],
    },
  ],
  total: 1,
  ...overrides,
});

// Mirror the useInfiniteQuery result shape the panel consumes (pages[] + paging helpers).
const mockState = (
  value: Partial<{
    pages: BrowsePublicDataLakesResult[];
    isLoading: boolean;
    isFetchingNextPage: boolean;
    isError: boolean;
    hasNextPage: boolean;
  }> = {}
) => {
  const { pages, ...rest } = value;
  return {
    data: pages === undefined ? { pages: [page()] } : { pages },
    isLoading: false,
    isFetchingNextPage: false,
    isError: false,
    hasNextPage: false,
    fetchNextPage,
    ...rest,
  };
};

const mockHook = (value: Parameters<typeof mockState>[0] = {}) =>
  useBrowsePublicDataLakes.mockReturnValue(mockState(value));

describe('DataLakeDiscoverPanel', () => {
  beforeEach(() => {
    useBrowsePublicDataLakes.mockReset();
    fetchNextPage.mockReset();
    followMutate.mockReset();
    unfollowMutate.mockReset();
    followEnabled.mockReturnValue(false);
  });

  it('explains what a public lake is, without subscribe or sidebar copy', () => {
    mockHook();
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    const panel = screen.getByTestId('datalake-discover-panel');
    expect(panel).toHaveTextContent('Public lakes are readable by everyone and can ground your answers.');
    expect(panel).not.toHaveTextContent('subscribe');
    expect(panel).not.toHaveTextContent('sidebar');
  });

  it('renders a card with name, description, owner, updated date, trusted sites and file count', () => {
    mockHook();
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    const card = screen.getByTestId('datalake-discover-card-lk1');
    expect(within(card).getByTestId('datalake-discover-name-lk1')).toHaveTextContent('Sales Intelligence');
    expect(within(card).getByTestId('datalake-discover-description-lk1')).toHaveTextContent(
      'Quarterly decks and notes'
    );
    expect(within(card).getByTestId('datalake-discover-owner-lk1')).toHaveTextContent('Ada Owner');
    expect(within(card).getByTestId('datalake-discover-updated-lk1')).toHaveTextContent(/^Updated .*2026/);
    expect(within(card).getByTestId('datalake-discover-trusted-lk1')).toHaveTextContent(
      'Trusted sites: example.org, docs.example.com'
    );
    expect(within(card).getByTestId('datalake-discover-files-lk1')).toHaveTextContent('12 files');
    expect(screen.getByTestId('datalake-discover-count')).toHaveTextContent('Showing 1 of 1');
  });

  it('drops the tag-prefix chip and the byte count', () => {
    mockHook();
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    const card = screen.getByTestId('datalake-discover-card-lk1');
    expect(screen.queryByTestId('datalake-discover-prefix-lk1')).not.toBeInTheDocument();
    expect(card).not.toHaveTextContent('sales:');
    expect(card).not.toHaveTextContent(/KB|bytes/);
  });

  it('shows a fallback line for a lake without a description, and no trusted-sites line without sites', () => {
    const [base] = page().data;
    mockHook({ pages: [page({ data: [{ ...base, description: undefined, trustedSites: [] }] })] });
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    expect(screen.getByTestId('datalake-discover-description-lk1')).toHaveTextContent('No description yet.');
    expect(screen.queryByTestId('datalake-discover-trusted-lk1')).not.toBeInTheDocument();
  });

  it('accumulates lakes across pages and reads total from the first page', () => {
    mockHook({
      pages: [
        page({ total: 30 }),
        { data: [{ ...page().data[0], id: 'lk2', slug: 'ops', name: 'Ops Lake' }], total: 30 },
      ],
    });
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    expect(screen.getByTestId('datalake-discover-card-lk1')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-discover-card-lk2')).toBeInTheDocument();
    expect(screen.getByTestId('datalake-discover-count')).toHaveTextContent('Showing 2 of 30');
  });

  it('shows an "Owned by you" chip and hides the owner chip for the caller’s own lake', () => {
    mockHook({ pages: [page({ data: [{ ...page().data[0], isOwn: true, ownerDisplayName: 'Ada Owner' }] })] });
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    expect(screen.getByText('Owned by you')).toBeInTheDocument();
    expect(screen.queryByText('Ada Owner')).not.toBeInTheDocument();
  });

  it('renders an empty state when there are no public lakes', () => {
    mockHook({ pages: [{ data: [], total: 0 }] });
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    expect(screen.getByTestId('datalake-discover-empty')).toBeInTheDocument();
  });

  it('passes the typed search query through to the hook', async () => {
    mockHook();
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    await userEvent.type(screen.getByTestId('datalake-discover-search').querySelector('input')!, 'sales');
    // Offset paging keeps a fixed page size, so the hook takes only the (debounced) search term.
    expect(useBrowsePublicDataLakes).toHaveBeenLastCalledWith('sales');
  });

  it('calls fetchNextPage once when Load more is clicked, passing only the search term to the hook', async () => {
    mockHook({ hasNextPage: true });
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    // The browse hook is mocked in this file, so limit/offset are not observable here - this
    // asserts only the panel's half of the contract: search term in, one fetchNextPage out.
    // The fixed-limit offset paging itself is guarded in app/hooks/data/dataLakes.test.ts.
    expect(useBrowsePublicDataLakes).toHaveBeenLastCalledWith('');
    await userEvent.click(screen.getByTestId('datalake-discover-load-more'));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('hides Load more when there is no next page', () => {
    mockHook({ hasNextPage: false });
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    expect(screen.queryByTestId('datalake-discover-load-more')).not.toBeInTheDocument();
  });

  describe('with EnableLakeFollow on', () => {
    beforeEach(() => followEnabled.mockReturnValue(true));

    const withFollow = (overrides: Partial<BrowsePublicDataLakesResult['data'][number]>) => {
      const [base] = page().data;
      return page({ data: [{ ...base, isFollowed: false, followerCount: 0, ...overrides }] });
    };

    it('says what following does', () => {
      mockHook({ pages: [withFollow({})] });
      render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

      expect(screen.getByTestId('datalake-discover-subtitle')).toHaveTextContent(
        'Find public lakes to follow. Following adds a lake to your list and lets the assistant use it.'
      );
    });

    it('shows the follower count only at 3 or more', () => {
      mockHook({ pages: [withFollow({ followerCount: 2 })] });
      const { unmount } = render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });
      expect(screen.queryByTestId('datalake-discover-followers-lk1')).not.toBeInTheDocument();
      unmount();

      mockHook({ pages: [withFollow({ followerCount: 3 })] });
      render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });
      expect(screen.getByTestId('datalake-discover-followers-lk1')).toHaveTextContent('3 followers');
    });

    it("offers no Follow button on the caller's own lake", () => {
      mockHook({ pages: [withFollow({ isOwn: true })] });
      render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

      expect(screen.queryByTestId('lake-follow-btn-lk1')).not.toBeInTheDocument();
    });

    it('Follow, then Following, then Unfollow calls the mutations without opening the preview', async () => {
      const user = userEvent.setup();
      mockHook({ pages: [withFollow({ isFollowed: false })] });
      const { rerender } = render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

      await user.click(screen.getByTestId('lake-follow-btn-lk1'));
      expect(followMutate).toHaveBeenCalledWith({ id: 'lk1', name: 'Sales Intelligence' });
      expect(screen.queryByTestId('mock-viewer')).not.toBeInTheDocument();

      // The mutation's invalidation refetches the page with isFollowed set.
      mockHook({ pages: [withFollow({ isFollowed: true })] });
      rerender(<DataLakeDiscoverPanel />);
      const following = screen.getByTestId('lake-following-btn-lk1');
      expect(following).toHaveTextContent('Following');

      // Move the pointer off first: it last sat on the Follow button this rerender removed.
      await user.hover(screen.getByTestId('datalake-discover-subtitle'));
      await user.hover(following);
      expect(following).toHaveTextContent('Unfollow');
      await user.click(following);
      expect(unfollowMutate).toHaveBeenCalledWith({ id: 'lk1', name: 'Sales Intelligence' });
      expect(screen.queryByTestId('mock-viewer')).not.toBeInTheDocument();
    });

    it('reveals Unfollow on a first tap where there is no hover', async () => {
      const user = userEvent.setup();
      mockHook({ pages: [withFollow({ isFollowed: true })] });
      render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

      const following = screen.getByTestId('lake-following-btn-lk1');
      // Keyboard activation stands in for a touch tap: neither fires mouseenter.
      following.focus();
      await user.keyboard('{Enter}');
      expect(following).toHaveTextContent('Unfollow');
      expect(unfollowMutate).not.toHaveBeenCalled();
      await user.keyboard('{Enter}');
      expect(unfollowMutate).toHaveBeenCalledTimes(1);
    });

    it('offers Unfollow in the menu too', async () => {
      const user = userEvent.setup();
      mockHook({ pages: [withFollow({ isFollowed: true })] });
      render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

      await user.click(screen.getByTestId('lake-follow-menu-lk1'));
      await user.click(await screen.findByTestId('lake-unfollow-menuitem-lk1'));
      expect(unfollowMutate).toHaveBeenCalledWith({ id: 'lk1', name: 'Sales Intelligence' });
      expect(screen.queryByTestId('mock-viewer')).not.toBeInTheDocument();
    });
  });

  it('shows no Follow button or follower count while EnableLakeFollow is off', () => {
    const [base] = page().data;
    mockHook({ pages: [page({ data: [{ ...base, isFollowed: false, followerCount: 9 }] })] });
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    expect(screen.queryByTestId('lake-follow-btn-lk1')).not.toBeInTheDocument();
    expect(screen.queryByTestId('datalake-discover-followers-lk1')).not.toBeInTheDocument();
  });

  it('surfaces an error state', () => {
    useBrowsePublicDataLakes.mockReturnValue(mockState({ isError: true, pages: [] }));
    render(<DataLakeDiscoverPanel />, { wrapper: TestWrapper });

    expect(screen.getByTestId('datalake-discover-error')).toBeInTheDocument();
  });
});
