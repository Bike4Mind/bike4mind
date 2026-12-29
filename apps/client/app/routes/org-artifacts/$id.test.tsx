// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import OrgArtifactPage from './$id';

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
  navigate: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: { get: h.get, post: h.post, put: h.put, delete: h.delete },
}));
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ id: 'copy-1' }),
  useNavigate: () => h.navigate,
  Link: 'a',
  createLink: () => 'a',
}));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));
vi.mock('@client/app/components/artifacts/organization/OrgArtifactFrame', () => ({
  OrgArtifactFrame: ({ document }: { document: { html: string } }) => <div data-testid="frame">{document.html}</div>,
}));
vi.mock('@client/app/components/artifacts/organization/UpdateOrgArtifactDialog', () => ({
  UpdateOrgArtifactDialog: ({ baseVersion, onUpdated }: { baseVersion: number; onUpdated: (v: number) => void }) => (
    <button data-testid="fake-update" onClick={() => onUpdated(baseVersion + 1)}>
      replaces version {baseVersion}
    </button>
  ),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const copy = (version: number, extra: Record<string, unknown> = {}, isSharingOn = true) => ({
  data: {
    artifact: {
      id: 'copy-1',
      title: 'Quarterly plan',
      organization: { id: 'org-1', name: 'Acme' },
      role: 'manage',
      currentVersion: version,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'u-2', name: 'Priya' },
      deletedAt: null,
      ...extra,
    },
    isSharingOn,
    version,
    document: { html: `version ${version}`, links: [] },
  },
});
const notFound = Object.assign(new Error('Not found'), { isAxiosError: true, response: { status: 404, data: {} } });

const renderPage = () => {
  const client = new QueryClient();
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <OrgArtifactPage />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return {
    unmount,
    reload: () => act(() => client.invalidateQueries({ queryKey: ['org-artifact', 'copy-1'] })),
  };
};

describe('the organization artifact page', () => {
  beforeEach(() => Object.values(h).forEach(mock => mock.mockReset()));

  it('shows a viewer the page and no controls', async () => {
    h.get.mockResolvedValue(copy(1, { role: 'view' }));
    renderPage();
    expect(await screen.findByTestId('frame')).toHaveTextContent('version 1');
    expect(screen.getByTestId('org-artifact-subtitle')).toHaveTextContent('Acme - Updated a few seconds ago');
    ['update', 'access', 'more'].forEach(name =>
      expect(screen.queryByTestId(`org-artifact-${name}-btn`)).not.toBeInTheDocument()
    );
  });

  it('gives an editor Update only', async () => {
    h.get.mockResolvedValue(copy(1, { role: 'edit' }));
    renderPage();
    expect(await screen.findByTestId('org-artifact-update-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('org-artifact-access-btn')).not.toBeInTheDocument();
    expect(screen.queryByTestId('org-artifact-more-btn')).not.toBeInTheDocument();
  });

  it('is read-only while sharing is off, but access can still be removed', async () => {
    h.get.mockResolvedValue(copy(1, {}, false));
    renderPage();
    expect(await screen.findByTestId('org-artifact-readonly-notice')).toHaveTextContent(
      'Sharing is turned off for Acme.You can still read this.'
    );
    expect(screen.queryByTestId('org-artifact-update-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('org-artifact-access-btn')).toBeInTheDocument();
  });

  it('keeps the version on screen when someone updates, until the reader asks for it', async () => {
    h.get.mockResolvedValue(copy(1));
    const { reload } = renderPage();
    await screen.findByTestId('frame');
    h.get.mockResolvedValue(copy(2));
    await reload();

    expect(await screen.findByTestId('org-artifact-newer-notice')).toHaveTextContent('Updated by Priya');
    expect(screen.getByTestId('frame')).toHaveTextContent('version 1');
    fireEvent.click(screen.getByTestId('org-artifact-show-latest-btn'));
    await waitFor(() => expect(screen.getByTestId('frame')).toHaveTextContent('version 2'));
    expect(screen.queryByTestId('org-artifact-newer-notice')).not.toBeInTheDocument();
  });

  it('updates from the version on screen, not a newer one the reader has not seen', async () => {
    h.get.mockResolvedValue(copy(1));
    const { reload } = renderPage();
    await screen.findByTestId('frame');
    h.get.mockResolvedValue(copy(2));
    await reload();
    await screen.findByTestId('org-artifact-newer-notice');
    fireEvent.click(screen.getByTestId('org-artifact-update-btn'));
    expect(screen.getByTestId('fake-update')).toHaveTextContent('replaces version 1');
  });

  it('shows a deleted copy as deleted, with Restore as its only action', async () => {
    h.get.mockResolvedValue(copy(1, { deletedAt: new Date().toISOString() }));
    renderPage();
    expect(await screen.findByTestId('org-artifact-deleted-notice')).toHaveTextContent('Deleted a few seconds ago');
    ['update', 'access', 'more'].forEach(name =>
      expect(screen.queryByTestId(`org-artifact-${name}-btn`)).not.toBeInTheDocument()
    );

    h.post.mockResolvedValue({});
    h.get.mockResolvedValue(copy(1));
    fireEvent.click(screen.getByTestId('org-artifact-restore-btn'));
    expect(await screen.findByTestId('org-artifact-update-btn')).toBeInTheDocument();
    expect(h.post).toHaveBeenCalledWith('/api/org-artifacts/copy-1/restore');
    expect(screen.queryByTestId('org-artifact-deleted-notice')).not.toBeInTheDocument();
    expect(h.toastSuccess).toHaveBeenCalledWith('Restored "Quarterly plan"');
  });

  it('closes an open dialog when someone else deletes the copy', async () => {
    h.get.mockResolvedValue(copy(1));
    const { reload } = renderPage();
    fireEvent.click(await screen.findByTestId('org-artifact-update-btn'));
    h.get.mockResolvedValue(copy(1, { deletedAt: new Date().toISOString() }));
    await reload();
    expect(await screen.findByTestId('org-artifact-deleted-notice')).toBeInTheDocument();
    expect(screen.queryByTestId('fake-update')).not.toBeInTheDocument();

    h.post.mockResolvedValue({});
    h.get.mockResolvedValue(copy(1));
    fireEvent.click(screen.getByTestId('org-artifact-restore-btn'));
    await screen.findByTestId('org-artifact-update-btn');
    expect(screen.queryByTestId('fake-update')).not.toBeInTheDocument();
  });

  it('shows an update at once and can undo exactly that version', async () => {
    h.get.mockResolvedValue(copy(1));
    renderPage();
    fireEvent.click(await screen.findByTestId('org-artifact-update-btn'));
    h.get.mockResolvedValue(copy(2));
    fireEvent.click(screen.getByTestId('fake-update'));

    expect(await screen.findByTestId('org-artifact-updated-notice')).toHaveTextContent(
      'Everyone with access sees this version.'
    );
    expect(screen.getByTestId('frame')).toHaveTextContent('version 2');
    h.post.mockResolvedValue({ data: { id: 'copy-1', currentVersion: 3 } });
    h.get.mockResolvedValue(copy(3));
    fireEvent.click(screen.getByTestId('org-artifact-undo-btn'));
    await waitFor(() => expect(screen.getByTestId('frame')).toHaveTextContent('version 3'));
    expect(h.post).toHaveBeenCalledWith('/api/org-artifacts/copy-1/undo', { version: 2 });
    expect(screen.queryByTestId('org-artifact-updated-notice')).not.toBeInTheDocument();
  });

  it('takes the page off the screen when access ends', async () => {
    h.get.mockResolvedValue(copy(1));
    const { reload } = renderPage();
    await screen.findByTestId('frame');
    h.get.mockRejectedValue(notFound);
    await reload();
    expect(await screen.findByTestId('org-artifact-access-lost')).toBeInTheDocument();
    expect(screen.queryByTestId('frame')).not.toBeInTheDocument();
  });

  it('says the same for a missing copy and one the caller may not open', async () => {
    h.get.mockRejectedValue(notFound);
    renderPage();
    expect(await screen.findByTestId('org-artifact-not-found')).toHaveTextContent(
      'It may have been deleted, or you may not have access.'
    );
  });

  it('does not call an update shown when the new version could not load', async () => {
    h.get.mockResolvedValue(copy(1));
    renderPage();
    fireEvent.click(await screen.findByTestId('org-artifact-update-btn'));
    h.get.mockRejectedValue(Object.assign(new Error('refused'), { isAxiosError: true, response: { status: 400 } }));
    fireEvent.click(screen.getByTestId('fake-update'));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Couldn't load the latest version. Try again."));
    expect(screen.queryByTestId('org-artifact-updated-notice')).not.toBeInTheDocument();
  });

  it('closes the access dialog when managers lower their own access', async () => {
    const access = { data: { everyoneRole: null, members: [] } };
    const serve = (page: unknown) =>
      h.get.mockImplementation(async (url: string) => (url.endsWith('/access') ? access : page));
    serve(copy(1));
    const { reload } = renderPage();
    fireEvent.click(await screen.findByTestId('org-artifact-access-btn'));
    expect(await screen.findByTestId('org-artifact-access-dialog')).toBeInTheDocument();
    serve(copy(1, { role: 'view' }));
    await reload();
    await waitFor(() => expect(screen.queryByTestId('org-artifact-access-dialog')).not.toBeInTheDocument());
  });

  const deleteAndLeave = async () => {
    h.get.mockResolvedValue(copy(1));
    h.delete.mockResolvedValue({});
    const { unmount } = renderPage();
    fireEvent.click(await screen.findByTestId('org-artifact-more-btn'));
    fireEvent.click(await screen.findByTestId('org-artifact-menu-delete'));
    expect(h.delete).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId('org-artifact-delete-dialog-confirm-btn'));

    await waitFor(() =>
      expect(h.navigate).toHaveBeenCalledWith({ to: '/artifacts', search: { show: 'organization' } })
    );
    expect(h.delete).toHaveBeenCalledWith('/api/org-artifacts/copy-1');
    // As in the app: the toast with Undo outlives the page.
    unmount();
    h.navigate.mockReset();
    return () => act(async () => h.toastSuccess.mock.calls[0][1].action.onClick());
  };

  it('deletes after confirming, leaves the page and offers Undo', async () => {
    const pressUndo = await deleteAndLeave();
    h.post.mockResolvedValue({});
    await pressUndo();
    expect(h.post).toHaveBeenCalledWith('/api/org-artifacts/copy-1/restore');
    await waitFor(() =>
      expect(h.navigate).toHaveBeenCalledWith({ to: '/org-artifacts/$id', params: { id: 'copy-1' } })
    );
  });

  it('says so when Undo fails after the page is gone', async () => {
    const pressUndo = await deleteAndLeave();
    h.post.mockRejectedValue(notFound);
    await pressUndo();
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith('Could not restore this artifact'));
    expect(h.navigate).not.toHaveBeenCalled();
  });
});
