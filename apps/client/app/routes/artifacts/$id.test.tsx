// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const ARTIFACT_ID = 'artifact_html_desktop-mods_1700000000000_1';

const h = vi.hoisted(() => ({
  artifactResult: {} as Record<string, unknown>,
  versionCalls: [] as Array<[string | null, number | null]>,
  versionError: null as Error | null,
  livePages: [] as unknown[],
  livePageTotal: undefined as number | undefined,
  navigate: vi.fn(),
  delete: vi.fn(),
  get: vi.fn(),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, delete: h.delete, put: vi.fn() } }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (state: { currentUser: { id: string } }) => unknown) => select({ currentUser: { id: 'user-1' } }),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useSelectedAccount: (select: (state: { selectedAccount: null }) => unknown) => select({ selectedAccount: null }),
}));
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: vi.fn(), modal: null }),
}));
vi.mock('@client/app/components/ProfileModal/PublishedArtifactSettings', () => ({
  PublishedArtifactSettings: () => <div data-testid="published-artifact-settings-stub" />,
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

vi.mock('@tanstack/react-router', async () => {
  const ReactModule = await import('react');
  return {
    useParams: () => ({ id: ARTIFACT_ID }),
    useNavigate: () => h.navigate,
    Link: ReactModule.forwardRef<HTMLAnchorElement, { to: string } & Record<string, unknown>>(
      ({ to, ...rest }, ref) => <a ref={ref} href={to} {...rest} />
    ),
  };
});
vi.mock('@client/app/hooks/data/artifacts', () => ({
  useArtifact: () => h.artifactResult,
  useArtifactVersionContent: (artifactId: string | null, version: number | null) => {
    h.versionCalls.push([artifactId, version]);
    if (version && h.versionError) return { isPending: false, error: h.versionError };
    return version
      ? { data: { version, content: `<p>version ${version}</p>` }, isPending: false }
      : { isPending: false };
  },
}));
vi.mock('@client/app/components/artifacts/ArtifactVersionDropdown', () => ({
  ArtifactVersionDropdown: ({ onVersionChange }: { onVersionChange: (version: number) => void }) => (
    <div>
      <button data-testid="version-1-btn" onClick={() => onVersionChange(1)} />
      <button data-testid="version-2-btn" onClick={() => onVersionChange(2)} />
    </div>
  ),
}));
vi.mock('@client/app/components/artifacts/library/ArtifactContentView', () => ({
  ArtifactContentView: ({ content }: { content: string }) => <div data-testid="artifact-content">{content}</div>,
}));

import ArtifactPage from './$id';

const appTheme = extendTheme({ ...getThemeConfig() });

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <ArtifactPage />
      </CssVarsProvider>
    </QueryClientProvider>
  );

const LIVE_PAGE = {
  publicId: 'pub-1',
  tier: 'user',
  scopeId: 'user-1',
  slug: 'desktop-mods',
  title: 'Desktop Mods',
  visibility: 'public',
  gateKind: 'passphrase',
  viewCount: 7,
  source: { kind: 'bundle', artifactId: ARTIFACT_ID },
};

const loaded = (artifact: Record<string, unknown>) => ({
  isPending: false,
  error: null,
  data: {
    access: 'owner',
    artifact: {
      id: ARTIFACT_ID,
      type: 'html',
      title: 'Desktop Mods',
      version: 2,
      updatedAt: '2026-11-01T00:00:00.000Z',
      ...artifact,
    },
    content: { version: 2, content: '<p>current</p>' },
    source: { exists: null, name: null },
  },
});

describe('ArtifactPage', () => {
  beforeEach(() => {
    h.versionCalls = [];
    h.versionError = null;
    h.livePages = [];
    h.livePageTotal = undefined;
    h.navigate.mockReset();
    h.delete.mockReset().mockResolvedValue({ data: { success: true } });
    h.get.mockReset().mockImplementation(async (url: string) => {
      if (url.startsWith('/api/publish/artifacts?sourceArtifactId='))
        return { data: { artifacts: h.livePages, total: h.livePageTotal ?? h.livePages.length } };
      throw new Error(`unexpected GET ${url}`);
    });
  });

  it('shows a spinner while the artifact loads', () => {
    h.artifactResult = { isPending: true, error: null, data: undefined };
    renderPage();
    expect(screen.getByTestId('artifact-page-loading')).toBeInTheDocument();
  });

  it('shows a not-found message when the artifact is missing or not readable', () => {
    h.artifactResult = { isPending: false, error: new Error('Access denied'), data: undefined };
    renderPage();
    expect(screen.getByTestId('artifact-page-not-found')).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-content')).toBeNull();
  });

  it('opens a standalone artifact with its current content, from the API', async () => {
    h.artifactResult = loaded({});
    renderPage();
    expect(screen.getByTestId('artifact-page-title')).toHaveTextContent('Desktop Mods');
    expect(screen.getByTestId('artifact-content')).toHaveTextContent('<p>current</p>');
    expect(screen.getByTestId('artifact-page-meta')).toHaveTextContent('From API');
    expect(screen.getByTestId('artifact-page-back-link')).toHaveAttribute('href', '/artifacts');
    expect(await screen.findByTestId('artifact-page-status')).toHaveTextContent('Not published');
  });

  it('names the notebook it came from and links to it', () => {
    h.artifactResult = {
      ...loaded({ sessionId: 'session-1' }),
      data: { ...loaded({ sessionId: 'session-1' }).data, source: { exists: true, name: 'Launch notes' } },
    };
    renderPage();
    expect(screen.getByTestId('artifact-page-meta')).toHaveTextContent('From Launch notes notebook');
    expect(screen.getByTestId('artifact-source-link')).toHaveAttribute('href', '/notebooks/session-1');
  });

  it('offers Publish and no live bar when the artifact is not live', async () => {
    h.artifactResult = loaded({});
    renderPage();

    expect(await screen.findByTestId('artifact-publish-btn')).toHaveTextContent('Publish');
    expect(screen.queryByTestId('artifact-manage-access-btn')).toBeNull();
    expect(screen.queryByTestId('artifact-live-bar')).toBeNull();
  });

  it('shows the live link, its access and views, and Manage access when live', async () => {
    h.livePages = [LIVE_PAGE];
    h.artifactResult = loaded({});
    renderPage();

    const bar = await screen.findByTestId('artifact-live-bar');
    expect(within(bar).getByTestId('artifact-live-url')).toHaveTextContent(
      `${window.location.origin}/p/u/user-1/desktop-mods`
    );
    expect(screen.getByTestId('artifact-page-status')).toHaveAttribute('data-access', 'passphrase');
    expect(screen.getByTestId('artifact-page-meta')).toHaveTextContent('7 views');
    expect(screen.getByTestId('artifact-manage-access-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-publish-btn')).toBeNull();
  });

  it('opens the viewer full screen', () => {
    h.artifactResult = loaded({});
    renderPage();

    fireEvent.click(screen.getByTestId('artifact-page-fullscreen-btn'));

    expect(within(screen.getByTestId('artifact-page-fullscreen')).getByTestId('artifact-content')).toHaveTextContent(
      '<p>current</p>'
    );
  });

  it('deletes from the menu, taking the live page down, and returns to the list', async () => {
    h.livePages = [LIVE_PAGE];
    h.artifactResult = loaded({});
    renderPage();
    await screen.findByTestId('artifact-live-bar');

    fireEvent.click(screen.getByTestId('artifact-page-menu'));
    fireEvent.click(await screen.findByText('Delete...'));
    const dialog = await screen.findByTestId('artifact-delete-dialog');
    expect(within(dialog).getByTestId('artifact-delete-unpublish-checkbox')).toBeChecked();
    fireEvent.click(within(dialog).getByTestId('artifact-delete-confirm-btn'));

    await waitFor(() =>
      expect(h.delete).toHaveBeenCalledWith(`/api/artifacts/${ARTIFACT_ID}`, { data: { unpublish: true } })
    );
    await waitFor(() => expect(h.navigate).toHaveBeenCalledWith({ to: '/artifacts' }));
  });

  it('counts every live page in the delete dialog, past the first listing page', async () => {
    // The listing returns at most 200 pages; the server takes down all of them.
    h.livePages = Array.from({ length: 200 }, (_, index) => ({ ...LIVE_PAGE, publicId: `pub-${index}` }));
    h.livePageTotal = 201;
    h.artifactResult = loaded({});
    renderPage();
    await screen.findByTestId('artifact-live-bar');

    fireEvent.click(screen.getByTestId('artifact-page-menu'));
    fireEvent.click(await screen.findByText('Delete...'));
    const dialog = await screen.findByTestId('artifact-delete-dialog');
    expect(dialog).toHaveTextContent('Also take down all 201 of its live pages');
  });

  it('holds the actions until the live state loads, and offers a retry when it fails', async () => {
    h.livePages = [LIVE_PAGE];
    h.get.mockRejectedValueOnce(new Error('network'));
    h.artifactResult = loaded({});
    renderPage();

    const alert = await screen.findByTestId('artifact-page-live-error');
    expect(screen.queryByTestId('artifact-page-menu')).toBeNull();
    expect(screen.queryByTestId('artifact-publish-btn')).toBeNull();

    fireEvent.click(within(alert).getByText('Retry'));

    expect(await screen.findByTestId('artifact-manage-access-btn')).toBeInTheDocument();
    expect(screen.getByTestId('artifact-page-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-page-live-error')).toBeNull();
  });

  it('shows no publish controls to a reader the artifact was shared with', async () => {
    h.artifactResult = { ...loaded({}), data: { ...loaded({}).data, access: 'shared' } };
    renderPage();

    expect(screen.getByTestId('artifact-content')).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-publish-btn')).toBeNull();
    expect(screen.queryByTestId('artifact-page-menu')).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('names the notebook to a shared reader when the server sends it, and nothing when it does not', () => {
    const shared = loaded({ sessionId: 'session-1' });
    h.artifactResult = {
      ...shared,
      data: { ...shared.data, access: 'shared', source: { exists: true, name: 'Launch notes' } },
    };
    const { unmount } = renderPage();
    expect(screen.getByTestId('artifact-page-meta')).toHaveTextContent('From Launch notes notebook');
    expect(screen.getByTestId('artifact-source-link')).toHaveAttribute('href', '/notebooks/session-1');
    unmount();

    h.artifactResult = { ...shared, data: { ...shared.data, access: 'shared', source: undefined } };
    renderPage();
    expect(screen.getByTestId('artifact-page-meta')).not.toHaveTextContent('From');
  });

  it('switches to an older version and back to the current one', () => {
    h.artifactResult = loaded({});
    renderPage();

    fireEvent.click(screen.getByTestId('version-1-btn'));
    expect(screen.getByTestId('artifact-content')).toHaveTextContent('<p>version 1</p>');
    expect(h.versionCalls.at(-1)).toEqual([ARTIFACT_ID, 1]);

    fireEvent.click(screen.getByTestId('version-2-btn'));
    expect(screen.getByTestId('artifact-content')).toHaveTextContent('<p>current</p>');
    expect(h.versionCalls.at(-1)).toEqual([null, null]);
  });

  it('shows an error instead of an empty state when an older version fails to load', () => {
    h.artifactResult = loaded({});
    h.versionError = new Error('boom');
    renderPage();

    fireEvent.click(screen.getByTestId('version-1-btn'));
    expect(screen.getByTestId('artifact-page-version-error')).toBeInTheDocument();
    expect(screen.queryByTestId('artifact-page-no-content')).toBeNull();
  });
});
