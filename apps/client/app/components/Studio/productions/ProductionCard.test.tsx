import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type StudioCompositionSummaryResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

const h = vi.hoisted(() => ({ get: vi.fn(), getFile: vi.fn(), toastError: vi.fn() }));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { get: h.get } }));
vi.mock('@client/app/utils/filesAPICalls', () => ({ getFabFileByIdFromServer: h.getFile }));
vi.mock('sonner', () => ({ toast: { error: h.toastError } }));
vi.mock('@client/app/components/common/ConfirmationModal', () => ({ default: () => null }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children: ReactNode }) => (
    <a href={to.replace('$compositionId', params?.compositionId ?? '')} {...rest}>
      {children}
    </a>
  ),
}));

import ProductionCard from './ProductionCard';

const ID = 'c'.repeat(24);
const FILE = 'a'.repeat(24);
const LOCAL = `local_${'1'.repeat(32)}.png`;
const testId = `productions-row-${ID}`;

const summary: StudioCompositionSummaryResponse = {
  id: ID,
  title: 'Spring ad',
  template: 'ad_campaign',
  brief: {},
  brandKit: { colors: [], productFileIds: [] },
  createdAt: new Date('2026-11-01T10:00:00Z'),
  updatedAt: new Date('2026-11-02T10:00:00Z'),
};

const serve = (takeId: string, updatedAt = summary.updatedAt) =>
  h.get.mockResolvedValue({
    data: {
      composition: {
        ...summary,
        updatedAt: updatedAt.toISOString(),
        createdAt: summary.createdAt.toISOString(),
        shots: [{ id: 'shot-1', title: 'Opening', fileIds: [takeId], chosenFileId: takeId }],
        timeline: defaultStudioTimeline('ad_campaign'),
      },
    },
  });

const appTheme = extendTheme({ ...getThemeConfig() });
const renderCard = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (composition: StudioCompositionSummaryResponse) => (
    <QueryClientProvider client={client}>
      <CssVarsProvider theme={appTheme}>
        <ul>
          <ProductionCard composition={composition} />
        </ul>
      </CssVarsProvider>
    </QueryClientProvider>
  );
  const view = render(tree(summary));
  return { update: (composition: StudioCompositionSummaryResponse) => view.rerender(tree(composition)) };
};

beforeEach(() => {
  vi.clearAllMocks();
  serve(FILE);
  h.getFile.mockImplementation(async (id: string) => ({ mimeType: 'image/png', presignedUrl: `https://files/${id}` }));
});

afterEach(() => vi.unstubAllGlobals());

describe('ProductionCard', () => {
  it('opens the production from a link with no button inside it', () => {
    renderCard();
    const link = screen.getByTestId(`${testId}-open-link`);
    expect(link).toHaveAttribute('href', `/studio/productions/${ID}`);
    expect(link).toHaveTextContent('Spring ad');
    expect(link.querySelector('button')).toBeNull();
    expect(screen.getByTitle('Spring ad')).toBeInTheDocument();
    expect(screen.getByTestId(`${testId}-menu-btn`)).toHaveAccessibleName('Actions for Spring ad');
  });

  it('shows the poster, and the placeholder without a toast when the image fails', async () => {
    renderCard();
    const image = await screen.findByTestId(`${testId}-poster`);
    expect(image).toHaveAttribute('src', `https://files/${FILE}`);

    fireEvent.error(image);
    expect(screen.getByTestId(`${testId}-poster-placeholder`)).toBeInTheDocument();
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it('shows the placeholder for local-only files without asking the Library', async () => {
    serve(LOCAL);
    renderCard();
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    await act(() => new Promise(resolve => setTimeout(resolve)));
    expect(screen.getByTestId(`${testId}-poster-placeholder`)).toBeInTheDocument();
    expect(h.getFile).not.toHaveBeenCalled();
  });

  it('loads the production only once the card comes near the viewport', async () => {
    let intersect: (isIntersecting: boolean) => void = () => {};
    let options: IntersectionObserverInit | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void, init?: IntersectionObserverInit) {
          intersect = isIntersecting => callback([{ isIntersecting }]);
          options = init;
        }
        observe() {}
        disconnect() {}
      }
    );
    renderCard();
    act(() => intersect(false));
    expect(h.get).not.toHaveBeenCalled();
    expect(options?.rootMargin).toBe('200px');

    act(() => intersect(true));
    expect(await screen.findByTestId(`${testId}-poster`)).toBeInTheDocument();
  });

  it('reloads the poster when the list reports a newer version', async () => {
    const { update } = renderCard();
    await screen.findByTestId(`${testId}-poster`);

    const next = 'b'.repeat(24);
    const updatedAt = new Date('2026-11-03T10:00:00Z');
    serve(next, updatedAt);
    update({ ...summary, updatedAt });
    await waitFor(() => expect(screen.getByTestId(`${testId}-poster`)).toHaveAttribute('src', `https://files/${next}`));
    expect(h.get).toHaveBeenCalledTimes(2);
  });

  it('opens the menu from the keyboard and leaves focus in the rename field', async () => {
    renderCard();
    const menuButton = screen.getByTestId(`${testId}-menu-btn`);
    act(() => menuButton.focus());
    fireEvent.keyDown(menuButton, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByTestId(`${testId}-rename-btn`));
    await waitFor(() => expect(screen.getByTestId(`${testId}-rename-input`)).toHaveFocus());
  });
});
