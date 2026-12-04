import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { LakeFeedDecisionsWaiting, LakeFeedItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import LakeFeed from './LakeFeed';

const h = vi.hoisted(() => ({
  feed: {} as Record<string, unknown>,
  loadMore: vi.fn(),
  getFabFile: vi.fn(),
}));

vi.mock('@client/app/hooks/data/dataLakes', () => ({ useLakeFeed: () => h.feed }));
vi.mock('@client/app/hooks/data/fabFiles', () => ({ useGetFabFile: (id: string | null) => h.getFabFile(id) }));
vi.mock('../DataLakeArticlePanel', () => ({
  default: ({ file, canManage }: { file: { id: string }; canManage?: boolean }) => (
    <div data-testid="lake-feed-article-panel" data-file-id={file.id} data-can-manage={String(!!canManage)} />
  ),
}));

const appTheme = extendTheme({ ...getThemeConfig() });

const FILE_ITEM: LakeFeedItem = {
  kind: 'file_added',
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  at: '2026-08-02T12:00:00.000Z',
  fabFileId: 'f1',
  fileName: 'Harbour tides.md',
  source: { host: 'example.org', foundByResearch: true, admission: 'auto' },
};
const RUN_ITEM = {
  kind: 'run_finished',
  id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
  at: '2026-08-01T12:00:00.000Z',
  addedCount: 2,
  run: {
    id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
    status: 'completed',
    stopReason: 'exhausted',
    totals: { autoAdmitted: 2, proposed: 0, belowRelevance: 5 },
    levers: { minRelevance: 0.6 },
  },
} as unknown as LakeFeedItem;
const READER_RUN_ITEM: LakeFeedItem = {
  kind: 'run_finished',
  id: 'cccccccccccccccccccccccc',
  at: RUN_ITEM.at,
  addedCount: 1,
};

const setFeed = (over: { items?: LakeFeedItem[]; pinned?: LakeFeedDecisionsWaiting; [k: string]: unknown } = {}) => {
  h.feed = {
    isLoading: false,
    isError: false,
    items: [],
    hasMore: false,
    isLoadingMore: false,
    loadMore: h.loadMore,
    ...over,
  };
};

const renderFeed = (props: { canManage?: boolean; onOpenDecisions?: () => void } = {}) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <LakeFeed
        lakeId="lake1"
        lakeName="Harbour notes"
        canManage={!!props.canManage}
        canRebuild={!!props.canManage}
        onOpenDecisions={props.onOpenDecisions}
      />
    </CssVarsProvider>
  );

describe('LakeFeed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setFeed();
    h.getFabFile.mockImplementation((id: string | null) => ({
      data: id ? { id, fileName: 'Harbour tides.md' } : undefined,
      isLoading: false,
      isError: false,
    }));
  });

  it('shows a file with its title, host, added date and research label', () => {
    setFeed({ items: [FILE_ITEM] });
    renderFeed();
    const row = screen.getByTestId('lake-feed-file-f1');
    expect(row).toHaveTextContent('Harbour tides.md');
    expect(screen.getByTestId('lake-feed-file-host')).toHaveTextContent('example.org');
    expect(screen.getByTestId('lake-feed-file-date')).toHaveTextContent(/^Added .*2026/);
    expect(screen.getByTestId('lake-feed-file-research')).toHaveTextContent('Found by research');
    expect(screen.queryByTestId('lake-feed-file-admission')).toBeNull();
  });

  it('opens a file in the article panel and goes back to the list', async () => {
    setFeed({ items: [FILE_ITEM] });
    renderFeed({ canManage: true });
    const user = userEvent.setup({ delay: null });

    await user.click(screen.getByTestId('lake-feed-file-f1'));
    expect(h.getFabFile).toHaveBeenCalledWith('f1');
    expect(screen.getByTestId('lake-feed-article-panel')).toHaveAttribute('data-file-id', 'f1');
    expect(screen.getByTestId('lake-feed-article-panel')).toHaveAttribute('data-can-manage', 'true');

    await user.click(screen.getByTestId('lake-feed-back-btn'));
    expect(screen.getByTestId('lake-feed-file-f1')).toBeInTheDocument();
  });

  it('says so when an opened file cannot be read', async () => {
    h.getFabFile.mockReturnValue({ data: undefined, isLoading: false, isError: true });
    setFeed({ items: [FILE_ITEM] });
    renderFeed();
    await userEvent.setup({ delay: null }).click(screen.getByTestId('lake-feed-file-f1'));
    expect(screen.getByTestId('lake-feed-opened-error')).toBeInTheDocument();
  });

  it('gives a manager the run verdict, the drop hint, the admission label and the waiting decisions', async () => {
    const onOpenDecisions = vi.fn();
    setFeed({ items: [FILE_ITEM, RUN_ITEM], pinned: { kind: 'decisions_waiting', count: 3 } });
    renderFeed({ canManage: true, onOpenDecisions });

    expect(screen.getByTestId('lake-feed-file-admission')).toHaveTextContent('Auto-admitted');
    expect(screen.getByTestId(`lake-feed-run-${RUN_ITEM.id}`)).toHaveTextContent('Research added 2 items');
    expect(screen.getByTestId('lake-feed-run-status')).toHaveTextContent('Finished');
    expect(screen.getByTestId('lake-feed-run-hint')).toHaveTextContent('Minimum relevance');
    expect(screen.getByTestId('lake-feed-decisions-waiting')).toHaveTextContent('3 decisions waiting');

    await userEvent.setup({ delay: null }).click(screen.getByTestId('lake-feed-decisions-btn'));
    expect(onOpenDecisions).toHaveBeenCalled();
  });

  it('gives a reader only the added count for a run', () => {
    setFeed({ items: [READER_RUN_ITEM] });
    renderFeed();
    expect(screen.getByTestId(`lake-feed-run-${READER_RUN_ITEM.id}`)).toHaveTextContent('Research added 1 item');
    expect(screen.queryByTestId('lake-feed-run-status')).toBeNull();
    expect(screen.queryByTestId('lake-feed-run-hint')).toBeNull();
    expect(screen.queryByTestId('lake-feed-decisions-waiting')).toBeNull();
  });

  it('loads the next page on Load more', async () => {
    setFeed({ items: [FILE_ITEM], hasMore: true });
    renderFeed();
    await userEvent.setup({ delay: null }).click(screen.getByTestId('lake-feed-load-more-btn'));
    expect(h.loadMore).toHaveBeenCalledTimes(1);
  });

  it('shows the empty, loading and error states', () => {
    const { rerender } = renderFeed();
    expect(screen.getByTestId('lake-feed-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('lake-feed-load-more-btn')).toBeNull();

    const rerenderFeed = () =>
      rerender(
        <CssVarsProvider theme={appTheme}>
          <LakeFeed lakeId="lake1" lakeName="Harbour notes" canManage={false} canRebuild={false} />
        </CssVarsProvider>
      );
    setFeed({ isLoading: true });
    rerenderFeed();
    expect(screen.getByTestId('lake-feed-loading')).toBeInTheDocument();

    setFeed({ isError: true });
    rerenderFeed();
    expect(screen.getByTestId('lake-feed-error')).toBeInTheDocument();
  });

  it('shows a spinner, not the empty copy, while it walks past empty pages', () => {
    setFeed({ items: [], hasMore: true, autoFetching: true });
    renderFeed();
    expect(screen.getByTestId('lake-feed-loading')).toBeInTheDocument();
    expect(screen.queryByTestId('lake-feed-empty')).toBeNull();
  });

  it('points at Load more instead of saying nothing is new when empty pages still have more', async () => {
    setFeed({ items: [], hasMore: true });
    renderFeed();
    expect(screen.getByTestId('lake-feed-nothing-recent')).toHaveTextContent('Load older items');
    expect(screen.queryByTestId('lake-feed-empty')).toBeNull();
    await userEvent.setup({ delay: null }).click(screen.getByTestId('lake-feed-load-more-btn'));
    expect(h.loadMore).toHaveBeenCalled();
  });
});
