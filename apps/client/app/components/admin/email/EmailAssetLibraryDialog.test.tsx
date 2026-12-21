import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EmailAssetListItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { api } from '@client/app/contexts/ApiContext';
import EmailAssetLibraryDialog, { EMAIL_ASSETS_QUERY_KEY } from './EmailAssetLibraryDialog';

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }));

const currentUser = vi.hoisted(() => ({
  value: { isAdmin: false, adminPermissions: ['email-campaigns:manage'] } as {
    isAdmin: boolean;
    adminPermissions: string[];
  },
}));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: currentUser.value }) }));

const appTheme = extendTheme({ ...getThemeConfig() });

const item = (id: string, overrides: Partial<EmailAssetListItem> = {}): EmailAssetListItem => ({
  id,
  key: `email-assets/newsletters/2026-12/${id}.png`,
  url: `https://cdn.example.com/email-assets/newsletters/2026-12/${id}.png`,
  contentType: 'image/png',
  bytes: 2048,
  width: 800,
  height: 400,
  products: [],
  originalName: `${id}.png`,
  createdAt: '2026-12-01T00:00:00.000Z',
  large: false,
  purging: false,
  ...overrides,
});

const page = (items: EmailAssetListItem[], nextCursor: string | null = null, products: string[] = []) => ({
  data: { items, nextCursor, products },
});

const renderDialog = () => {
  const onInsert = vi.fn();
  const onClose = vi.fn();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CssVarsProvider theme={appTheme}>
        <EmailAssetLibraryDialog open onClose={onClose} onInsert={onInsert} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return { onInsert, onClose, queryClient };
};

const getMock = () => vi.mocked(api.get);

describe('EmailAssetLibraryDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    currentUser.value = { isAdmin: false, adminPermissions: ['email-campaigns:manage'] };
  });

  it('shows a loading state while the first page loads', () => {
    getMock().mockReturnValue(new Promise(() => undefined) as ReturnType<typeof api.get>);
    renderDialog();
    expect(screen.getByTestId('email-image-library-loading')).toBeInTheDocument();
  });

  it('shows the empty state with an upload action when the library is empty', async () => {
    getMock().mockResolvedValue(page([]));
    renderDialog();
    expect(await screen.findByText('No images yet')).toBeInTheDocument();
    expect(screen.getByTestId('email-image-upload-btn')).toBeInTheDocument();
  });

  it('shows an error with a working retry', async () => {
    getMock()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(page([item('a')]));
    renderDialog();
    const error = await screen.findByTestId('admin-error-state');
    fireEvent.click(within(error).getByRole('button'));
    expect(await screen.findByTestId('email-image-library-card')).toBeInTheDocument();
  });

  it('keeps Insert disabled until an image is selected, by click or keyboard', async () => {
    getMock().mockResolvedValue(page([item('a'), item('b')]));
    renderDialog();
    const cards = await screen.findAllByTestId('email-image-library-card');
    const insert = screen.getByTestId('email-image-library-insert-btn');
    expect(insert).toBeDisabled();
    expect(screen.getByText('Select an image to insert.')).toBeInTheDocument();

    fireEvent.click(cards[0]);
    expect(cards[0]).toHaveAttribute('aria-pressed', 'true');
    expect(insert).not.toBeDisabled();

    fireEvent.keyDown(cards[1], { key: 'Enter' });
    expect(cards[1]).toHaveAttribute('aria-pressed', 'true');
    expect(cards[0]).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(cards[0], { key: ' ' });
    expect(cards[0]).toHaveAttribute('aria-pressed', 'true');
  });

  it('inserts the selected image with its alt text', async () => {
    getMock().mockResolvedValue(page([item('a')]));
    const { onInsert, onClose } = renderDialog();
    fireEvent.click(await screen.findByTestId('email-image-library-card'));
    fireEvent.change(screen.getByTestId('email-image-library-alt-input'), { target: { value: '  Team photo ' } });
    fireEvent.click(screen.getByTestId('email-image-library-insert-btn'));
    expect(onInsert).toHaveBeenCalledWith({ id: 'a', url: item('a').url, width: 800 }, 'Team photo');
    expect(onClose).toHaveBeenCalled();
  });

  it('clears the insertion action when a selected library image disappears on refetch', async () => {
    getMock().mockResolvedValue(page([item('a')]));
    const { queryClient } = renderDialog();
    fireEvent.click(await screen.findByTestId('email-image-library-card'));
    const insert = screen.getByTestId('email-image-library-insert-btn');
    expect(insert).not.toBeDisabled();

    getMock().mockResolvedValue(page([]));
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: EMAIL_ASSETS_QUERY_KEY });
    });
    await waitFor(() => expect(insert).toBeDisabled());
  });

  it('shows the size, dimensions, large tag and product tags on a card', async () => {
    getMock().mockResolvedValue(page([item('a', { large: true, products: ['acme'], bytes: 300 * 1024 })]));
    renderDialog();
    const card = await screen.findByTestId('email-image-library-card');
    expect(within(card).getByText('a.png')).toBeInTheDocument();
    expect(within(card).getByText('800 x 400 \u00b7 300 KB')).toBeInTheDocument();
    expect(within(card).getByTestId('email-image-library-large-tag')).toBeInTheDocument();
    expect(within(card).getByText('acme')).toBeInTheDocument();
  });

  it('loads the next page with the cursor', async () => {
    getMock()
      .mockResolvedValueOnce(page([item('a')], 'a'))
      .mockResolvedValueOnce(page([item('b')]));
    renderDialog();
    fireEvent.click(await screen.findByTestId('email-image-library-load-more-btn'));
    await waitFor(() => expect(screen.getAllByTestId('email-image-library-card')).toHaveLength(2));
    expect(getMock()).toHaveBeenLastCalledWith('/api/admin/email/assets', { params: { cursor: 'a' } });
    expect(screen.queryByTestId('email-image-library-load-more-btn')).not.toBeInTheDocument();
  });

  it('filters by product and offers to clear a filter that matches nothing', async () => {
    getMock().mockImplementation((async (_url: string, config?: { params?: Record<string, string> }) =>
      config?.params?.product ? page([], null, ['acme']) : page([item('a')], null, ['acme'])) as typeof api.get);
    renderDialog();
    await screen.findByTestId('email-image-library-card');
    fireEvent.click(screen.getByTestId('admin-filter-email-image-library-product'));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /acme/ }));
    expect(await screen.findByText('No images match this filter')).toBeInTheDocument();
    expect(getMock()).toHaveBeenCalledWith('/api/admin/email/assets', { params: { product: 'acme' } });
    fireEvent.click(screen.getByTestId('email-image-library-clear-filters-btn'));
    expect(await screen.findByTestId('email-image-library-card')).toBeInTheDocument();
  });

  it('selects a fresh upload, tags it with the active filter and refetches the library', async () => {
    getMock().mockResolvedValue(page([item('a')]));
    vi.mocked(api.post).mockResolvedValue({
      data: {
        id: 'new',
        key: 'k',
        url: 'https://cdn.example.com/new.png',
        bytes: 10,
        width: 320,
        height: 100,
        sizeWarning: false,
        deduped: false,
      },
    });
    const { onInsert } = renderDialog();
    await screen.findByTestId('email-image-library-card');
    const file = new File([new Uint8Array([1])], 'new.png', { type: 'image/png' });
    fireEvent.change(screen.getByTestId('email-image-upload-input'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByTestId('email-image-library-insert-btn')).not.toBeDisabled());
    expect(getMock()).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('email-image-library-insert-btn'));
    expect(onInsert).toHaveBeenCalledWith({ id: 'new', url: 'https://cdn.example.com/new.png', width: 320 }, '');
  });

  const openCardMenu = async (index = 0) => {
    const buttons = await screen.findAllByTestId('email-image-library-card-actions-btn');
    fireEvent.click(buttons[index]);
  };

  it('offers Delete permanently only to a full admin', async () => {
    getMock().mockResolvedValue(page([item('a')]));
    renderDialog();
    await openCardMenu();
    expect(await screen.findByTestId('email-image-library-hide-item')).toBeInTheDocument();
    expect(screen.queryByTestId('email-image-library-delete-item')).not.toBeInTheDocument();
  });

  it('shows Delete permanently to a full admin', async () => {
    currentUser.value = { isAdmin: true, adminPermissions: [] };
    getMock().mockResolvedValue(page([item('a')]));
    renderDialog();
    await openCardMenu();
    expect(await screen.findByTestId('email-image-library-delete-item')).toBeInTheDocument();
  });

  it('opening the card menu does not select the card', async () => {
    getMock().mockResolvedValue(page([item('a')]));
    renderDialog();
    await openCardMenu();
    expect(screen.getByTestId('email-image-library-card')).toHaveAttribute('aria-pressed', 'false');
  });

  it('hides an image, clears its selection, and Undo restores and refetches it', async () => {
    getMock().mockResolvedValue(page([item('a'), item('b')]));
    vi.mocked(api.delete).mockResolvedValue({ data: { ok: true } });
    vi.mocked(api.post).mockResolvedValue({ data: { ok: true } });
    renderDialog();
    const cards = await screen.findAllByTestId('email-image-library-card');
    fireEvent.click(cards[0]);
    await openCardMenu(0);
    fireEvent.click(await screen.findByTestId('email-image-library-hide-item'));

    await waitFor(() => expect(screen.getAllByTestId('email-image-library-card')).toHaveLength(1));
    expect(api.delete).toHaveBeenCalledWith('/api/admin/email/assets/a');
    expect(screen.getByTestId('email-image-library-insert-btn')).toBeDisabled();
    expect(screen.getByTestId('email-image-library-hidden-notice')).toHaveTextContent('Image hidden from the library.');

    const callsBeforeUndo = getMock().mock.calls.length;
    fireEvent.click(screen.getByTestId('email-image-library-undo-hide-btn'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/admin/email/assets/a/restore'));
    await waitFor(() => expect(getMock().mock.calls.length).toBeGreaterThan(callsBeforeUndo));
    expect(await screen.findAllByTestId('email-image-library-card')).toHaveLength(2);
    expect(screen.queryByTestId('email-image-library-hidden-notice')).not.toBeInTheDocument();
  });

  it('keeps the hidden notice and shows an error when Undo fails', async () => {
    getMock().mockResolvedValue(page([item('a')]));
    vi.mocked(api.delete).mockResolvedValue({ data: { ok: true } });
    vi.mocked(api.post).mockRejectedValue(new Error('gone'));
    renderDialog();
    await openCardMenu();
    fireEvent.click(await screen.findByTestId('email-image-library-hide-item'));
    fireEvent.click(await screen.findByTestId('email-image-library-undo-hide-btn'));

    expect(await screen.findByTestId('email-image-library-action-error')).toHaveTextContent(
      'The image could not be restored.'
    );
    expect(screen.getByTestId('email-image-library-hidden-notice')).toBeInTheDocument();
  });

  it('keeps the card and shows an error when hiding fails', async () => {
    getMock().mockResolvedValue(page([item('a')]));
    vi.mocked(api.delete).mockRejectedValue(new Error('nope'));
    renderDialog();
    await openCardMenu();
    fireEvent.click(await screen.findByTestId('email-image-library-hide-item'));
    expect(await screen.findByTestId('email-image-library-action-error')).toHaveTextContent(
      'The image could not be hidden.'
    );
    expect(screen.getByTestId('email-image-library-card')).toBeInTheDocument();
    expect(screen.queryByTestId('email-image-library-hidden-notice')).not.toBeInTheDocument();
  });

  const startDelete = async () => {
    currentUser.value = { isAdmin: true, adminPermissions: [] };
    renderDialog();
    await openCardMenu();
    fireEvent.click(await screen.findByTestId('email-image-library-delete-item'));
    await screen.findByText('Delete image permanently');
    fireEvent.click(screen.getByRole('button', { name: 'Uploaded by mistake' }));
  };

  it('lets a full admin retry a pending deletion without letting them select or hide the image', async () => {
    getMock().mockImplementation((async (url: string) =>
      url.endsWith('/usage')
        ? { data: { templateCount: 0 } }
        : page([item('a', { purging: true })])) as typeof api.get);
    vi.mocked(api.post).mockResolvedValue({ data: { ok: true } });
    currentUser.value = { isAdmin: true, adminPermissions: [] };
    const { onInsert } = renderDialog();
    const card = await screen.findByTestId('email-image-library-card');
    expect(within(card).getByText('Deletion pending')).toBeInTheDocument();
    expect(card.querySelector('img')).toBeNull();
    fireEvent.click(card);
    expect(screen.getByTestId('email-image-library-insert-btn')).toBeDisabled();
    expect(onInsert).not.toHaveBeenCalled();

    await openCardMenu();
    expect(screen.queryByTestId('email-image-library-hide-item')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Retry permanent deletion' }));
    fireEvent.click(screen.getByRole('button', { name: 'Uploaded by mistake' }));
    fireEvent.change(screen.getByTestId('email-image-library-delete-dialog-typed-input'), {
      target: { value: 'a.png' },
    });
    const confirm = screen.getByTestId('email-image-library-delete-dialog-confirm-btn');
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.queryByTestId('email-image-library-card')).not.toBeInTheDocument());
    expect(api.post).toHaveBeenCalledWith('/api/admin/email/assets/a/purge', {
      reason: expect.stringContaining('Uploaded by mistake'),
    });
  });

  it('deletes permanently only after the file name is typed, sending the reason', async () => {
    getMock().mockResolvedValue(page([item('a'), item('b')]));
    vi.mocked(api.post).mockResolvedValue({ data: { ok: true } });
    await startDelete();
    const confirm = screen.getByTestId('email-image-library-delete-dialog-confirm-btn');
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByTestId('email-image-library-delete-dialog-typed-input'), {
      target: { value: 'a.png' },
    });
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.queryByText('Delete image permanently')).not.toBeInTheDocument());
    expect(api.post).toHaveBeenCalledWith('/api/admin/email/assets/a/purge', {
      reason: expect.stringContaining('Uploaded by mistake'),
    });
    expect(screen.getAllByTestId('email-image-library-card')).toHaveLength(1);
  });

  it('refreshes the card and leaves the confirmation open with an error when the delete fails', async () => {
    let purging = false;
    getMock().mockImplementation((async (url: string) =>
      url.endsWith('/usage') ? { data: { templateCount: 0 } } : page([item('a', { purging })])) as typeof api.get);
    vi.mocked(api.post).mockImplementation(async () => {
      purging = true;
      throw new Error('storage down');
    });
    await startDelete();
    fireEvent.change(screen.getByTestId('email-image-library-delete-dialog-typed-input'), {
      target: { value: 'a.png' },
    });
    const confirm = screen.getByTestId('email-image-library-delete-dialog-confirm-btn');
    await waitFor(() => expect(confirm).not.toBeDisabled());
    fireEvent.click(confirm);
    expect(await screen.findByTestId('email-image-library-delete-error')).toHaveTextContent(
      'The image could not be deleted.'
    );
    expect(screen.getByText('Delete image permanently')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('email-image-library-delete-dialog-cancel-btn'));
    expect(await screen.findByText('Deletion pending')).toBeInTheDocument();
  });

  it('warns how many templates still embed the image', async () => {
    getMock().mockImplementation((async (url: string) =>
      url.endsWith('/usage') ? { data: { templateCount: 2 } } : page([item('a')])) as typeof api.get);
    await startDelete();
    expect(await screen.findByTestId('email-image-library-delete-usage')).toHaveTextContent('Used in 2 templates.');
    expect(api.get).toHaveBeenCalledWith('/api/admin/email/assets/a/usage');
  });

  it('shows no usage warning when no template embeds the image', async () => {
    getMock().mockImplementation((async (url: string) =>
      url.endsWith('/usage') ? { data: { templateCount: 0 } } : page([item('a')])) as typeof api.get);
    await startDelete();
    await waitFor(() =>
      expect(screen.getByTestId('email-image-library-delete-dialog-hint')).toHaveTextContent('Type the file name')
    );
    expect(screen.queryByTestId('email-image-library-delete-usage')).not.toBeInTheDocument();
    expect(screen.queryByTestId('email-image-library-delete-usage-error')).not.toBeInTheDocument();
  });

  it('says the usage check is still running instead of showing no warning', async () => {
    getMock().mockImplementation(((url: string) =>
      url.endsWith('/usage')
        ? new Promise(() => undefined)
        : Promise.resolve(page([item('a')]))) as unknown as typeof api.get);
    await startDelete();
    fireEvent.change(screen.getByTestId('email-image-library-delete-dialog-typed-input'), {
      target: { value: 'a.png' },
    });
    expect(await screen.findByTestId('email-image-library-delete-dialog-hint')).toHaveTextContent(
      'Checking where this image is used.'
    );
    expect(screen.getByTestId('email-image-library-delete-dialog-confirm-btn')).toBeDisabled();
  });

  it('says the usage check failed instead of showing no warning', async () => {
    getMock().mockImplementation((async (url: string) => {
      if (url.endsWith('/usage')) throw new Error('usage down');
      return page([item('a')]);
    }) as typeof api.get);
    await startDelete();
    expect(await screen.findByTestId('email-image-library-delete-usage-error')).toHaveTextContent(
      'Could not check which templates use this image.'
    );
    expect(screen.getByTestId('email-image-library-delete-dialog-hint')).toHaveTextContent('Type the file name');
  });
});
