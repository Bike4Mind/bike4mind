import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { ISessionDocument } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { NotebookFilesButton } from './NotebookFilesButton';

const h = vi.hoisted(() => ({ userId: 'reader', get: vi.fn(), open: vi.fn() }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (select: (s: unknown) => unknown) => select({ currentUser: { id: h.userId } }),
}));
vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get } }));
vi.mock('@client/app/hooks/useSessionLayout', () => ({ openFileInChatViewer: h.open }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, values?: Record<string, number>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')),
  }),
}));

const appTheme = extendTheme({ ...getThemeConfig() });
const LONG_NAME = `${'quarterly-planning-'.repeat(8)}.pdf`;

const renderButton = (knowledgeIds: string[]) => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (ids: string[]) => (
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <NotebookFilesButton
          session={{ id: 's1', userId: 'owner', knowledgeIds: ids } as unknown as ISessionDocument}
        />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  const view = render(tree(knowledgeIds));
  return { rerender: (ids: string[]) => view.rerender(tree(ids)) };
};

const respond = (ids: string[], omitted = 0) =>
  h.get.mockResolvedValue({
    data: ids.map(id => ({ id, fileName: id === 'pinned' ? LONG_NAME : `${id}.txt`, mimeType: 'text/plain' })),
    headers: { 'x-omitted-file-count': String(omitted) },
  });

const button = () => screen.queryByTestId('session-notebook-files-btn');

describe('NotebookFilesButton', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.userId = 'reader';
  });

  it.each(['reader', 'editor'])('lists the pinned files to a %s and opens one beside the chat', async userId => {
    h.userId = userId;
    respond(['pinned', 'message-file']);
    renderButton(['PINNED']);

    await userEvent.click(await screen.findByRole('button', { name: 'Files in this notebook' }));

    const item = screen.getByTestId('session-notebook-files-item-pinned');
    expect(item).toHaveAttribute('title', LONG_NAME);
    expect(screen.queryByTestId('session-notebook-files-item-message-file')).not.toBeInTheDocument();
    expect(screen.queryByTestId('session-notebook-files-omitted')).not.toBeInTheDocument();

    await userEvent.click(item);
    expect(h.open).toHaveBeenCalledWith(expect.objectContaining({ id: 'pinned' }), null);
  });

  it('is reachable and operable from the keyboard', async () => {
    respond(['pinned']);
    renderButton(['pinned']);
    await screen.findByTestId('session-notebook-files-btn');

    await userEvent.tab();
    expect(button()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{Enter}');

    expect(h.open).toHaveBeenCalledWith(expect.objectContaining({ id: 'pinned' }), null);
  });

  it('is not shown to the owner, who is not asked for the list', () => {
    h.userId = 'owner';
    respond(['pinned']);
    renderButton(['pinned']);

    expect(button()).not.toBeInTheDocument();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('is not shown with nothing to open and nothing omitted', async () => {
    respond(['message-file']);
    renderButton([]);

    await waitFor(() => expect(h.get).toHaveBeenCalled());
    await waitFor(() => expect(button()).not.toBeInTheDocument());
  });

  it.each([
    [1, "1 file in this notebook isn't shared with you"],
    [2, "2 files in this notebook aren't shared with you"],
  ])('shows %d omitted file(s) as a count only', async (omitted, line) => {
    respond([], omitted);
    renderButton(['hidden']);

    await userEvent.click(await screen.findByTestId('session-notebook-files-btn'));

    expect(screen.getByTestId('session-notebook-files-omitted')).toHaveTextContent(line);
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
  });

  it('follows a change to the pinned files', async () => {
    respond(['pinned']);
    const { rerender } = renderButton(['pinned']);
    await screen.findByTestId('session-notebook-files-btn');

    respond(['pinned', 'added']);
    rerender(['pinned', 'added']);
    await userEvent.click(screen.getByTestId('session-notebook-files-btn'));

    expect(await screen.findByTestId('session-notebook-files-item-added')).toBeInTheDocument();
    expect(h.get).toHaveBeenCalledTimes(2);
  });
});
