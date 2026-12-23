// @vitest-environment jsdom
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { OrgArtifactSummary } from '@bike4mind/common';
import { OrgArtifactList } from './OrgArtifactList';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), toastSuccess: vi.fn(), toastError: vi.fn() }));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post } }));
vi.mock('@/app/contexts/ApiContext', () => ({ api: { get: h.get, post: h.post } }));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
  Link: ({ to, children }: { to: string; children?: React.ReactNode }) => <a href={to}>{children}</a>,
}));
vi.mock('sonner', () => ({ toast: { success: h.toastSuccess, error: h.toastError } }));

const appTheme = extendTheme({ ...getThemeConfig() });
const renderList = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CssVarsProvider theme={appTheme}>
        <OrgArtifactList />
      </CssVarsProvider>
    </QueryClientProvider>
  );

const copy = (id: string, title: string): OrgArtifactSummary => ({
  id,
  title,
  organization: { id: 'org-1', name: 'Acme' },
  role: 'manage',
  currentVersion: 1,
  updatedAt: '2026-11-01T00:00:00.000Z',
  updatedBy: { id: 'u-2', name: 'Priya' },
  deletedAt: null,
});

/** Answers the shared and the deleted list separately, as the server does. */
const serve = (lists: { shared?: OrgArtifactSummary[]; deleted?: OrgArtifactSummary[] }) =>
  h.get.mockImplementation(async (url: string) => ({
    data: {
      items: (url.includes('deleted=true') ? lists.deleted : lists.shared) ?? [],
      hasMore: false,
      organizations: [{ id: 'org-1', name: 'Acme' }],
    },
  }));

beforeEach(() => {
  Object.values(h).forEach(mock => mock.mockReset());
});

describe('OrgArtifactList', () => {
  it('links each copy to its page', async () => {
    serve({ shared: [copy('copy-1', 'Quarterly plan')] });
    renderList();

    const row = await screen.findByTestId('org-artifact-row-copy-1');
    expect(row.textContent).toContain('Acme - Priya');
    expect(screen.getByText('Quarterly plan').closest('a')?.getAttribute('href')).toBe('/org-artifacts/copy-1');
  });

  it('explains an empty list', async () => {
    serve({});
    renderList();
    expect(await screen.findByText('Nothing shared yet')).toBeTruthy();
  });

  it('restores a deleted copy without linking to it', async () => {
    serve({ shared: [], deleted: [copy('copy-2', 'Old plan')] });
    h.post.mockResolvedValue({ data: {} });
    renderList();

    fireEvent.click(await screen.findByTestId('org-artifact-list-deleted-btn'));
    const restore = await screen.findByTestId('org-artifact-restore-copy-2');
    expect(screen.getByText('Old plan').closest('a')).toBeNull();

    serve({ shared: [copy('copy-2', 'Old plan')], deleted: [] });
    fireEvent.click(restore);
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalledWith('Restored "Old plan"'));
    expect(h.post).toHaveBeenCalledWith('/api/org-artifacts/copy-2/restore');
    expect(await screen.findByText('Nothing deleted')).toBeTruthy();

    fireEvent.click(screen.getByTestId('org-artifact-list-deleted-btn'));
    expect(await screen.findByTestId('org-artifact-row-copy-2')).toBeTruthy();
  });

  it('says so when a restore is refused', async () => {
    serve({ deleted: [copy('copy-2', 'Old plan')] });
    h.post.mockRejectedValue(new Error('refused'));
    renderList();

    fireEvent.click(await screen.findByTestId('org-artifact-list-deleted-btn'));
    fireEvent.click(await screen.findByTestId('org-artifact-restore-copy-2'));
    await waitFor(() => expect(h.toastError).toHaveBeenCalled());
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });
});
