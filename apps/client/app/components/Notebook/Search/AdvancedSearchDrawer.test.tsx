import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import AdvancedSearchDrawer from './AdvancedSearchDrawer';

const socket = vi.hoisted(() => ({ handlers: new Map<string, (data: unknown) => unknown>() }));

vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock('@client/app/hooks/useAdvancedSearch', () => ({
  useAdvancedSearch: () => ({ isDrawerOpen: true, closeDrawer: vi.fn(), resetFilters: vi.fn() }),
  useActiveFilters: () => ({ hasActive: false, count: 0, filters: { dateRange: {} } }),
  useSemanticSearchState: () => ({
    query: '',
    results: null,
    useReRanking: true,
    isSearching: false,
    error: null,
    toggleReRanking: vi.fn(),
  }),
}));
vi.mock('@client/app/hooks/data/semanticSearch', () => ({
  useSemanticSearch: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: { isAdmin: true } }) }));
vi.mock('@client/app/hooks/useAccessToken', () => ({ useAccessToken: () => 'token' }));
vi.mock('@client/app/contexts/WebsocketContext', () => {
  const subscribeToAction = (action: string, handler: (data: unknown) => unknown) => {
    socket.handlers.set(action, handler);
    return () => {};
  };
  return { useWebsocket: () => ({ subscribeToAction }) };
});
vi.mock('./QuickFilters', () => ({ default: () => null }));
vi.mock('./DateRangePicker', () => ({ default: () => null }));
vi.mock('./ContentSizeFilter', () => ({ default: () => null }));
vi.mock('./SourceTypeFilter', () => ({ default: () => null }));
vi.mock('./SearchResultsCounter', () => ({ default: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });

// green[950] on light surfaces, green[800] on dark ones.
const TEXT = { light: 'rgb(22, 114, 48)', dark: 'rgb(31, 184, 75)' };

const renderIn = (mode: 'light' | 'dark') =>
  render(
    <CssVarsProvider theme={appTheme} defaultMode={mode} modeStorageKey={`advanced-search-test-${mode}`}>
      <AdvancedSearchDrawer metadata={null} />
    </CssVarsProvider>
  );

const colorOf = (testId: string) => getComputedStyle(screen.getByTestId(testId)).color;

describe.each(['light', 'dark'] as const)('AdvancedSearchDrawer green text in %s mode', mode => {
  beforeEach(() => {
    socket.handlers.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ spiderJobId: 'job', totalNotebooks: 3 }) }))
    );
  });

  it('colours the active Re-rank and similarity pills and the similarity label', () => {
    renderIn(mode);

    expect(colorOf('rerank-toggle')).toBe(TEXT[mode]);
    expect(colorOf('rerank-toggle-icon')).toBe(TEXT[mode]);

    fireEvent.click(screen.getByTestId('similarity-toggle'));
    expect(colorOf('similarity-value-label')).toBe(TEXT[mode]);

    // The similarity pill only turns green once the value leaves the 50% default.
    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.7' } });
    expect(screen.getByTestId('similarity-toggle').textContent).toBe('70%');
    expect(colorOf('similarity-toggle')).toBe(TEXT[mode]);
    expect(colorOf('similarity-toggle-icon')).toBe(TEXT[mode]);
    expect(colorOf('similarity-value-label')).toBe(TEXT[mode]);
  });

  it('colours every grooming result count', async () => {
    renderIn(mode);

    fireEvent.click(screen.getByRole('tab', { name: 'Zen Garden Grooming' }));
    for (const label of ['Message Counts', 'Curation', 'Summarization', 'Auto-Tagging', 'Semantic Embeddings']) {
      fireEvent.click(screen.getByText(label));
    }
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /preview 5 operations/i }));
    });
    await act(async () => {
      await socket.handlers.get('spider_complete')?.({
        spiderJobId: 'job',
        totalNotebooks: 3,
        dryRun: true,
        stats: {
          messageCountsUpdated: 1,
          notebooksCurated: 2,
          notebooksSummarized: 3,
          notebooksTagged: 4,
          messagesEmbedded: 5,
        },
      });
    });

    for (const id of ['message-count', 'curation', 'summarize', 'tags', 'embeddings']) {
      expect(colorOf(`spider-result-${id}`), id).toBe(TEXT[mode]);
    }
  });
});
