import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { EmailAssetListItem } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { api } from '@client/app/contexts/ApiContext';
import EmailAssetLibraryDialog from './EmailAssetLibraryDialog';

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: vi.fn(), post: vi.fn() } }));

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
  ...overrides,
});

const page = (items: EmailAssetListItem[], nextCursor: string | null = null, products: string[] = []) => ({
  data: { items, nextCursor, products },
});

const renderDialog = () => {
  const onInsert = vi.fn();
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CssVarsProvider theme={appTheme}>
        <EmailAssetLibraryDialog open onClose={onClose} onInsert={onInsert} />
      </CssVarsProvider>
    </QueryClientProvider>
  );
  return { onInsert, onClose };
};

const getMock = () => vi.mocked(api.get);

describe('EmailAssetLibraryDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
});
