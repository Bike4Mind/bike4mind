// @vitest-environment jsdom
import React, { useEffect, useState } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  getOrgArtifacts: async (_url: string): Promise<{ data: unknown }> => ({ data: null }),
  delete: vi.fn(),
  put: vi.fn(),
  publishAndShare: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('@client/app/hooks/useExploreEnabled', () => ({
  useExploreEnabled: () => ({ ready: true, enabled: true, available: true }),
}));
vi.mock('@/app/contexts/ApiContext', () => ({
  api: {
    // The library also asks which organizations it can share with; that answer stays out of h.get's queue.
    get: (url: string, ...rest: unknown[]) =>
      url.startsWith('/api/org-artifacts') ? h.getOrgArtifacts(url) : h.get(url, ...rest),
    delete: h.delete,
    put: h.put,
  },
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    // The library also asks which organizations it can share with; that answer stays out of h.get's queue.
    get: (url: string, ...rest: unknown[]) =>
      url.startsWith('/api/org-artifacts') ? h.getOrgArtifacts(url) : h.get(url, ...rest),
    delete: h.delete,
    put: h.put,
  },
}));
vi.mock('@tanstack/react-router', async () => {
  const ReactModule = await import('react');
  return {
    Link: ReactModule.forwardRef<HTMLAnchorElement, { to: string } & Record<string, unknown>>(
      ({ to, ...rest }, ref) => <a ref={ref} href={to} {...rest} />
    ),
  };
});
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (state: { currentUser: { id: string } }) => unknown) => select({ currentUser: { id: 'user-1' } }),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useSelectedAccount: (select: (state: { selectedAccount: null }) => unknown) => select({ selectedAccount: null }),
}));
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: h.publishAndShare, modal: null }),
}));
vi.mock('@client/app/components/ProfileModal/PublishedArtifactSettings', () => ({
  PublishedArtifactSettings: () => <div data-testid="published-artifact-settings-stub" />,
}));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: vi.fn() } }));

import { ArtifactLibrary } from './ArtifactLibrary';
import { useArtifactLibraryView } from '@client/app/stores/useArtifactLibraryView';
import type { ArtifactLibrarySearch } from './artifactLibrarySearch';

const appTheme = extendTheme({ ...getThemeConfig() });
const MIDDLE_DOT = '\u00b7';

const live = (publicId: string, extra: Record<string, unknown> = {}) => ({
  publicId,
  url: `/p/u/user-1/${publicId}`,
  visibility: 'public',
  gateKind: 'passphrase',
  access: 'passphrase',
  viewCount: 42,
  viewsLast7Days: [0, 1, 0, 3, 0, 0, 2],
  lastViewedAt: '2026-11-03T12:00:00.000Z',
  thumbnailUrl: null,
  publishedAt: '2026-11-01T00:00:00.000Z',
  liveCount: 1,
  ...extra,
});

const artifactRow = (index: number, extra: Record<string, unknown> = {}) => ({
  rowKind: 'artifact',
  id: `artifact_html_item-${index}_1700000000000_${index}`,
  type: 'html',
  title: `Artifact ${index}`,
  version: 3,
  updatedAt: '2026-11-01T00:00:00.000Z',
  live: null,
  sourceExists: null,
  sourceName: null,
  ...extra,
});

type PageRowOptions = {
  type?: string;
  title?: string;
  sourceKind?: 'reply' | 'fabfile' | 'bundle';
  sessionId?: string;
  orphanReason?: 'deletedArtifact' | 'uploadedDirectly' | null;
  sourceExists?: boolean | null;
  sourceName?: string | null;
};

const pageRow = (publicId: string, options: PageRowOptions = {}) => {
  const { type = 'reply', title = `Page ${publicId}`, sourceKind = 'reply', sessionId, orphanReason = null } = options;
  return {
    rowKind: 'page',
    id: publicId,
    type,
    title,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-02T00:00:00.000Z',
    live: live(publicId),
    page: {
      publicId,
      tier: 'user',
      scopeId: 'user-1',
      slug: publicId,
      title,
      visibility: 'public',
      source: { kind: sourceKind, ...(sessionId ? { sessionId } : {}) },
      viewCount: 42,
      saveImageCount: 3,
      searchCount: 7,
      versionsCount: 5,
    },
    orphanReason,
    sourceExists: options.sourceExists ?? null,
    sourceName: options.sourceName ?? null,
  };
};

const FACETS = {
  all: 3,
  live: 1,
  notPublished: 2,
  byAccess: { public: 0, passphrase: 1, domain: 0, organization: 0, project: 0, private: 0 },
  byType: {},
};

const page = (rows: unknown[], facets: unknown = FACETS, offset = 0) => ({
  data: {
    artifacts: rows,
    pagination: { total: rows.length, limit: 20, offset, hasMore: false },
    ...(offset === 0 ? { facets } : {}),
  },
});

let latestSearch: ArtifactLibrarySearch = {};

const LibraryHarness = ({ initialSearch }: { initialSearch: ArtifactLibrarySearch }) => {
  const [search, setSearch] = useState<ArtifactLibrarySearch>(initialSearch);
  useEffect(() => {
    latestSearch = search;
  }, [search]);
  return <ArtifactLibrary search={search} onSearchChange={setSearch} />;
};

const renderLibrary = (initialSearch: ArtifactLibrarySearch = { show: 'all' }) =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <LibraryHarness initialSearch={initialSearch} />
      </CssVarsProvider>
    </QueryClientProvider>
  );

const listCalls = () => h.get.mock.calls.filter(([url]) => String(url).startsWith('/api/artifacts?'));
const requestedParams = (callIndex: number) =>
  new URLSearchParams(String(listCalls()[callIndex][0]).split('?')[1] ?? '');

/** Each item's label, without its shortcut hint. */
const menuLabels = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole('menuitem')
    .map(item => {
      const copy = item.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('[data-shortcut]').forEach(node => node.remove());
      return copy.textContent;
    });

const openFilters = () => {
  if (!screen.queryByTestId('artifact-library-filter-popover'))
    fireEvent.click(screen.getByTestId('artifact-library-filter-btn'));
  return screen.getByTestId('artifact-library-filter-popover');
};

describe('ArtifactLibrary with live pages merged in', () => {
  beforeEach(() => {
    h.get.mockReset();
    h.delete.mockReset().mockResolvedValue({ data: {} });
    h.put.mockReset().mockResolvedValue({ data: {} });
    h.publishAndShare.mockReset();
    h.toastSuccess.mockReset();
    useArtifactLibraryView.setState({ view: 'list' });
    latestSearch = {};
  });

  describe('default filter', () => {
    it('opens on Live when the first page says something is live', async () => {
      h.get.mockResolvedValue(page([artifactRow(1, { live: live('pub-1') })], { ...FACETS, live: 1 }));
      renderLibrary({});

      expect(
        await screen.findByTestId('artifact-library-row-artifact_html_item-1_1700000000000_1')
      ).toBeInTheDocument();
      expect(screen.getByTestId('artifact-filter-status-live')).toHaveAttribute('aria-pressed', 'true');
      expect(listCalls()).toHaveLength(1);
      expect(requestedParams(0).get('liveStatus')).toBe('live');
      expect(requestedParams(0).get('includePages')).toBe('true');
    });

    it('falls back to All with no empty Live flash when nothing is live', async () => {
      let resolveAll: (value: unknown) => void = () => {};
      const allPage = new Promise(resolve => {
        resolveAll = resolve;
      });
      h.get
        .mockResolvedValueOnce(page([], { ...FACETS, all: 1, live: 0, notPublished: 1 }))
        .mockReturnValueOnce(allPage);
      renderLibrary({});

      await waitFor(() => expect(listCalls()).toHaveLength(2));
      expect(requestedParams(1).has('liveStatus')).toBe(false);
      expect(screen.getByTestId('artifact-library-loading')).toBeInTheDocument();
      expect(screen.queryByTestId('artifact-library-empty-live')).toBeNull();
      expect(screen.queryByTestId('artifact-library-empty')).toBeNull();

      resolveAll(page([artifactRow(1)], { ...FACETS, all: 1, live: 0, notPublished: 1 }));

      expect(
        await screen.findByTestId('artifact-library-row-artifact_html_item-1_1700000000000_1')
      ).toBeInTheDocument();
      expect(screen.getByTestId('artifact-filter-status-all')).toHaveAttribute('aria-pressed', 'true');
      expect(screen.queryByTestId('artifact-library-empty-live')).toBeNull();
    });

    it('requests All straight away for an explicit show=all', async () => {
      h.get.mockResolvedValue(page([artifactRow(1)]));
      renderLibrary({ show: 'all' });

      await screen.findByTestId('artifact-library-table');
      expect(listCalls()).toHaveLength(1);
      expect(requestedParams(0).has('liveStatus')).toBe(false);
      expect(requestedParams(0).get('includePages')).toBe('true');
    });
  });

  describe('group headers in the All view', () => {
    const facets = { ...FACETS, all: 5, live: 12, notPublished: 34 };

    it('puts live rows first under LIVE and the rest under NOT PUBLISHED, as presentation rows', async () => {
      h.get.mockResolvedValue(
        page([artifactRow(1, { live: live('pub-1') }), pageRow('page-1'), artifactRow(2), artifactRow(3)], facets)
      );
      renderLibrary({ show: 'all' });

      const liveHeader = await screen.findByTestId('artifact-library-group-live');
      const draftHeader = screen.getByTestId('artifact-library-group-not-published');
      expect(liveHeader).toHaveTextContent(`LIVE ${MIDDLE_DOT} 12`);
      expect(draftHeader).toHaveTextContent(`NOT PUBLISHED ${MIDDLE_DOT} 34`);
      expect(liveHeader).toHaveAttribute('role', 'presentation');
      expect(draftHeader).toHaveAttribute('role', 'presentation');

      const rows = Array.from(screen.getByTestId('artifact-library-table').querySelectorAll('tbody > tr')).map(row =>
        row.getAttribute('data-testid')
      );
      expect(rows).toEqual([
        'artifact-library-group-live',
        'artifact-library-row-artifact_html_item-1_1700000000000_1',
        'artifact-library-row-page-page-1',
        'artifact-library-group-not-published',
        'artifact-library-row-artifact_html_item-2_1700000000000_2',
        'artifact-library-row-artifact_html_item-3_1700000000000_3',
      ]);
    });

    it('omits the header of a group with no loaded row', async () => {
      h.get.mockResolvedValue(page([artifactRow(1, { live: live('pub-1') })], facets));
      renderLibrary({ show: 'all' });

      await screen.findByTestId('artifact-library-group-live');
      expect(screen.queryByTestId('artifact-library-group-not-published')).toBeNull();
    });

    it('omits the live header when only unpublished rows are loaded', async () => {
      h.get.mockResolvedValue(page([artifactRow(2)], facets));
      renderLibrary({ show: 'all' });

      await screen.findByTestId('artifact-library-group-not-published');
      expect(screen.queryByTestId('artifact-library-group-live')).toBeNull();
    });

    it('shows no headers on Live', async () => {
      h.get.mockResolvedValue(page([artifactRow(1, { live: live('pub-1') }), pageRow('page-1')], facets));
      renderLibrary({ show: 'live' });

      await screen.findByTestId('artifact-library-table');
      expect(screen.queryByTestId('artifact-library-group-live')).toBeNull();
      expect(screen.queryByTestId('artifact-library-group-not-published')).toBeNull();
    });

    it('shows no headers in the grid', async () => {
      useArtifactLibraryView.setState({ view: 'grid' });
      h.get.mockResolvedValue(page([artifactRow(1, { live: live('pub-1') }), artifactRow(2)], facets));
      renderLibrary({ show: 'all' });

      await screen.findByTestId('artifact-library-grid');
      expect(screen.queryByTestId('artifact-library-group-live')).toBeNull();
      expect(screen.queryByTestId('artifact-library-group-not-published')).toBeNull();
    });
  });

  describe('page rows', () => {
    const rows = () => [
      pageRow('reply-ok', {
        title: 'Reply with notebook',
        sessionId: 'session-9',
        sourceExists: true,
        sourceName: 'Launch notes',
      }),
      pageRow('reply-anon', { title: 'Reply without name', sessionId: 'session-8', sourceExists: true }),
      pageRow('file-1', { type: 'file', title: 'A file', sourceKind: 'fabfile' }),
      pageRow('orphan-1', {
        type: 'html',
        title: 'Orphan',
        sourceKind: 'bundle',
        orphanReason: 'deletedArtifact',
      }),
      pageRow('direct-1', {
        type: 'html',
        title: 'Direct',
        sourceKind: 'bundle',
        orphanReason: 'uploadedDirectly',
      }),
    ];

    it('describes where each page came from', async () => {
      h.get.mockResolvedValue(page(rows(), { ...FACETS, live: 5, all: 5 }));
      renderLibrary({ show: 'live' });

      const reply = await screen.findByTestId('artifact-library-row-page-reply-ok');
      expect(reply).toHaveTextContent('Reply in Launch notes notebook');
      expect(within(reply).getByTestId('artifact-source-link')).toHaveAttribute('href', '/notebooks/session-9');

      const anonymous = screen.getByTestId('artifact-library-row-page-reply-anon');
      expect(anonymous).toHaveTextContent('Reply in a notebook');
      expect(within(anonymous).queryByTestId('artifact-source-link')).toBeNull();

      expect(screen.getByTestId('artifact-library-row-page-file-1')).toHaveTextContent('Published file');
      expect(screen.getByTestId('artifact-library-row-page-orphan-1')).toHaveTextContent(
        'Live page of a deleted artifact'
      );
      expect(screen.getByTestId('artifact-library-row-page-direct-1')).toHaveTextContent('Uploaded directly');
    });

    it('opens the live page from the title and shows its views', async () => {
      h.get.mockResolvedValue(page(rows(), { ...FACETS, live: 5, all: 5 }));
      renderLibrary({ show: 'live' });

      const row = await screen.findByTestId('artifact-library-row-page-file-1');
      const title = within(row).getByTestId('artifact-library-item-link');
      expect(title).toHaveAttribute('target', '_blank');
      expect(title).toHaveAttribute('href', `${window.location.origin}/p/u/user-1/file-1`);
      expect(title).toHaveTextContent('A file');

      const cells = Array.from(row.querySelectorAll('td')).map(cell => cell.textContent);
      expect(cells[2]).toBe('File');
      expect(cells[3]).toBe('42');
    });

    it('offers the page menu in order, without Rename, Download or Delete', async () => {
      h.get.mockResolvedValue(page(rows(), { ...FACETS, live: 5, all: 5 }));
      renderLibrary({ show: 'live' });

      fireEvent.click(await screen.findByTestId('artifact-row-menu-reply-ok'));
      const menu = await screen.findByTestId('artifact-row-menu-reply-ok-list');
      expect(menuLabels(menu)).toEqual([
        'Open',
        'Copy link',
        'Share...',
        'Page settings...',
        'Open source notebook',
        'Export...',
        'Unpublish',
      ]);
      expect(within(menu).getByText('Open source notebook').closest('a')).toHaveAttribute(
        'href',
        '/notebooks/session-9'
      );
      fireEvent.keyDown(menu, { key: 'Escape' });
    });

    it('leaves out Open source notebook when the notebook is not accessible, and for files', async () => {
      h.get.mockResolvedValue(page(rows(), { ...FACETS, live: 5, all: 5 }));
      renderLibrary({ show: 'live' });

      fireEvent.click(await screen.findByTestId('artifact-row-menu-reply-anon'));
      const replyMenu = await screen.findByTestId('artifact-row-menu-reply-anon-list');
      expect(menuLabels(replyMenu)).not.toContain('Open source notebook');
      fireEvent.keyDown(replyMenu, { key: 'Escape' });

      fireEvent.click(screen.getByTestId('artifact-row-menu-file-1'));
      const fileMenu = await screen.findByTestId('artifact-row-menu-file-1-list');
      expect(menuLabels(fileMenu)).toEqual([
        'Open',
        'Copy link',
        'Share...',
        'Page settings...',
        'Export...',
        'Unpublish',
      ]);
    });

    it('caps the title column so a long reply excerpt cannot push the row menu off screen', async () => {
      h.get.mockResolvedValue(page([pageRow('long-reply', { title: 'A long reply excerpt '.repeat(20) })]));
      renderLibrary();

      const row = await screen.findByTestId('artifact-library-row-page-long-reply');
      // jsdom has no layout, so this checks the rule that lets the cell truncate rather than its width.
      expect(row.querySelector('td')).toHaveStyle({ width: '100%', maxWidth: '0' });
    });

    it('unpublishes the one page through the publish route and refetches the list', async () => {
      h.get.mockResolvedValue(page(rows(), { ...FACETS, live: 5, all: 5 }));
      renderLibrary({ show: 'live' });

      fireEvent.click(await screen.findByTestId('artifact-row-menu-file-1'));
      fireEvent.click(await screen.findByTestId('artifact-row-menu-unpublish'));
      const dialog = await screen.findByTestId('artifact-unpublish-dialog');
      expect(dialog).toHaveTextContent('Unpublish "A file"?');
      expect(dialog).toHaveTextContent('The live link stops working for everyone.');
      expect(dialog).not.toHaveTextContent('The artifact itself stays here.');

      const callsBefore = listCalls().length;
      fireEvent.click(within(dialog).getByTestId('artifact-unpublish-confirm-btn'));

      await waitFor(() => expect(h.delete).toHaveBeenCalledWith('/api/publish/artifacts/file-1'));
      expect(h.delete).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(listCalls().length).toBeGreaterThan(callsBefore));
      expect(h.toastSuccess).toHaveBeenCalledWith('Unpublished. The live link no longer works.');
    });

    it('sends one unpublish request when the confirm button is clicked twice', async () => {
      h.get.mockResolvedValue(page(rows(), { ...FACETS, live: 5, all: 5 }));
      renderLibrary({ show: 'live' });

      fireEvent.click(await screen.findByTestId('artifact-row-menu-file-1'));
      fireEvent.click(await screen.findByTestId('artifact-row-menu-unpublish'));
      const confirm = within(await screen.findByTestId('artifact-unpublish-dialog')).getByTestId(
        'artifact-unpublish-confirm-btn'
      );

      fireEvent.click(confirm);
      fireEvent.click(confirm);

      await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Unpublished. The live link no longer works.'));
      expect(h.delete).toHaveBeenCalledTimes(1);
    });

    it('opens Page settings with the stats header', async () => {
      h.get.mockResolvedValue(page(rows(), { ...FACETS, live: 5, all: 5 }));
      renderLibrary({ show: 'live' });

      fireEvent.click(await screen.findByTestId('artifact-row-menu-file-1'));
      fireEvent.click(await screen.findByTestId('artifact-row-menu-page-settings'));

      const modal = await screen.findByTestId('artifact-page-settings-modal');
      expect(within(modal).getByTestId('artifact-page-settings-header')).toHaveTextContent(
        `A file ${MIDDLE_DOT} 42 views ${MIDDLE_DOT} 3 saves ${MIDDLE_DOT} 7 searches`
      );
      expect(within(modal).getByTestId('published-artifact-settings-stub')).toBeInTheDocument();
    });
  });

  describe('gallery', () => {
    it('shows a live card with its badge, short URL, views and last view, and a draft with its source', async () => {
      useArtifactLibraryView.setState({ view: 'grid' });
      h.get.mockResolvedValue(
        page(
          [artifactRow(1, { live: live('pub-1') }), artifactRow(2, { updatedAt: '2026-11-01T12:00:00.000Z' })],
          FACETS
        )
      );
      renderLibrary({ show: 'all' });

      const card = await screen.findByTestId('artifact-library-row-artifact_html_item-1_1700000000000_1');
      expect(within(card).getByTestId('artifact-library-badge-artifact_html_item-1_1700000000000_1')).toHaveTextContent(
        'Live'
      );
      expect(
        within(card).getByTestId('artifact-library-card-subtitle-artifact_html_item-1_1700000000000_1')
      ).toHaveTextContent(`${window.location.host}/p/u/\u2026/pub-1`);
      expect(card).toHaveTextContent('42');
      expect(card).toHaveTextContent('Viewed Nov 3');
      expect(within(card).getByLabelText('Copy live link for Artifact 1')).toBeInTheDocument();

      const draft = screen.getByTestId('artifact-library-row-artifact_html_item-2_1700000000000_2');
      expect(
        within(draft).getByTestId('artifact-library-badge-artifact_html_item-2_1700000000000_2')
      ).toHaveTextContent('Not published');
      expect(draft).toHaveTextContent('From API');
      expect(draft).toHaveTextContent('Updated Nov 1');
      expect(within(draft).getByLabelText('Publish Artifact 2')).toBeInTheDocument();
    });

    it('opens on the gallery the first time', async () => {
      localStorage.removeItem('artifact-library-view');
      useArtifactLibraryView.setState(useArtifactLibraryView.getInitialState());
      h.get.mockResolvedValue(page([artifactRow(1)], FACETS));
      renderLibrary({ show: 'all' });

      expect(await screen.findByTestId('artifact-library-grid')).toBeInTheDocument();
    });

    it('shows skeleton cards while the first page loads', () => {
      useArtifactLibraryView.setState({ view: 'grid' });
      h.get.mockReturnValue(new Promise(() => {}));
      renderLibrary({ show: 'all' });

      expect(screen.getByTestId('artifact-library-loading').querySelectorAll('li')).toHaveLength(6);
    });
  });

  describe('status badge', () => {
    it('counts further live pages as +N', async () => {
      h.get.mockResolvedValue(page([artifactRow(1, { live: live('pub-1', { liveCount: 3 }) })]));
      renderLibrary({ show: 'all' });

      const badge = await screen.findByTestId('artifact-library-status-artifact_html_item-1_1700000000000_1');
      expect(badge).toHaveTextContent('Passphrase +2');
    });

    it('shows no count for a single live page', async () => {
      h.get.mockResolvedValue(page([artifactRow(1, { live: live('pub-1') })]));
      renderLibrary({ show: 'all' });

      const badge = await screen.findByTestId('artifact-library-status-artifact_html_item-1_1700000000000_1');
      expect(badge.textContent).toBe('Passphrase');
    });
  });

  describe('empty Live state', () => {
    it('offers Show all, which switches the status to All', async () => {
      h.get.mockResolvedValue(page([], { ...FACETS, live: 0 }));
      renderLibrary({ show: 'live' });

      const empty = await screen.findByTestId('artifact-library-empty-live');
      expect(empty).toHaveTextContent('No live pages yet');
      expect(empty).toHaveTextContent('Publish an artifact to get a link you can share.');

      fireEvent.click(within(empty).getByTestId('artifact-library-show-all-btn'));

      await waitFor(() => expect(latestSearch.show).toBe('all'));
      await waitFor(() => expect(requestedParams(listCalls().length - 1).has('liveStatus')).toBe(false));
    });
  });

  describe('Reply and File type filters', () => {
    it('appear only when the facet counts them, with their counts', async () => {
      h.get.mockResolvedValue(page([pageRow('page-1')], { ...FACETS, byType: { reply: 2, file: 0, html: 4 } }));
      renderLibrary({ show: 'all' });
      await screen.findByTestId('artifact-library-table');
      const types = within(openFilters()).getByRole('group', { name: 'Type' });

      expect(screen.getByTestId('artifact-filter-type-reply')).toBeInTheDocument();
      expect(types).toHaveTextContent('Reply2');
      expect(types).toHaveTextContent('HTML4');
      expect(screen.queryByTestId('artifact-filter-type-file')).toBeNull();
      expect(screen.getByTestId('artifact-filter-type-html')).toBeInTheDocument();
    });

    it('are absent when there are no replies or files', async () => {
      h.get.mockResolvedValue(page([artifactRow(1)], { ...FACETS, byType: { html: 1 } }));
      renderLibrary({ show: 'all' });

      await screen.findByTestId('artifact-library-table');
      within(openFilters()).getByTestId('artifact-filter-type-html');
      expect(screen.queryByTestId('artifact-filter-type-reply')).toBeNull();
      expect(screen.queryByTestId('artifact-filter-type-file')).toBeNull();
    });

    it('are hidden on Not published, where no page can match', async () => {
      h.get.mockResolvedValue(page([artifactRow(1)], { ...FACETS, byType: { reply: 2, file: 1 } }));
      renderLibrary({ show: 'notPublished' });

      await screen.findByTestId('artifact-library-table');
      within(openFilters()).getByTestId('artifact-filter-type-html');
      expect(screen.queryByTestId('artifact-filter-type-reply')).toBeNull();
      expect(screen.queryByTestId('artifact-filter-type-file')).toBeNull();
    });

    it('stay visible while selected, and send the reply and file types', async () => {
      h.get.mockResolvedValue(page([pageRow('page-1')], { ...FACETS, byType: { reply: 1, file: 1 } }));
      renderLibrary({ show: 'all' });

      await screen.findByTestId('artifact-library-table');
      fireEvent.click(within(openFilters()).getByTestId('artifact-filter-type-reply'));
      fireEvent.click(screen.getByTestId('artifact-filter-type-file'));

      await waitFor(() => expect(requestedParams(listCalls().length - 1).getAll('type')).toEqual(['reply', 'file']));
      expect(latestSearch.type).toEqual(['reply', 'file']);
      expect(screen.getByTestId('artifact-filter-type-reply')).toBeChecked();
    });
  });
});
