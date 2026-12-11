import type { ReactNode } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { describe, expect, it, vi } from 'vitest';
import { defaultStudioTimeline, type StudioCompositionResponse } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';

vi.mock('@client/app/utils/filesAPICalls', () => ({
  getFabFileByIdFromServer: async (id: string) => ({
    id,
    fileName: `${id}.mp4`,
    mimeType: 'video/mp4',
    fileUrl: `https://files.test/${id}`,
  }),
}));

import ProductStoryView from './ProductStoryView';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const base: StudioCompositionResponse = {
  id: 'c'.repeat(24),
  title: 'Acme Notes launch',
  template: 'product_story',
  brief: {},
  brandKit: { colors: [], productFileIds: [] },
  shots: [],
  timeline: defaultStudioTimeline('product_story'),
  createdAt: new Date('2026-11-01T10:00:00Z'),
  updatedAt: new Date('2026-11-02T10:00:00Z'),
} as StudioCompositionResponse;

describe('ProductStoryView', () => {
  it('plays each deliverable and shows the review state', async () => {
    const composition: StudioCompositionResponse = {
      ...base,
      review: { status: 'needs_review' },
      deliverables: [
        {
          kind: 'video',
          aspectRatio: '9:16',
          fileId: 'a'.repeat(24),
          posterFileId: 'b'.repeat(24),
          durationMs: 20_000,
        },
        { kind: 'video', aspectRatio: '16:9', fileId: 'd'.repeat(24), durationMs: 20_000 },
      ],
      socialCopy: { x: 'Acme Notes ships tags' },
    };
    render(<ProductStoryView composition={composition} />, { wrapper: TestWrapper });

    expect(screen.getByTestId('product-story-view')).toHaveTextContent('Acme Notes launch');
    expect(screen.getByTestId('product-story-view')).toHaveTextContent('Product story');
    expect(screen.getByTestId('product-story-review-chip')).toHaveTextContent('Needs review');
    const portrait = await screen.findByTestId('product-story-deliverable-9x16');
    expect(portrait).toHaveAttribute('src', `https://files.test/${'a'.repeat(24)}`);
    expect(portrait).toHaveAttribute('controls');
    expect(portrait).toHaveAttribute('poster', `https://files.test/${'b'.repeat(24)}`);
    expect(portrait).toHaveAttribute('aria-label', '9:16 cut');
    expect(await screen.findByTestId('product-story-deliverable-16x9')).toHaveAttribute('aria-label', '16:9 cut');
    expect(screen.getByTestId('product-story-copy-x')).toHaveTextContent('Acme Notes ships tags');
    expect(screen.getByTestId('product-story-view')).toHaveTextContent('Review this draft in Bike4Mind Desktop');
  });

  it('shows an image post as 1:1 and 4:5 image tiles, with no video', async () => {
    const composition: StudioCompositionResponse = {
      ...base,
      deliverables: [
        { kind: 'image', aspectRatio: '4:5', fileId: 'e'.repeat(24) },
        { kind: 'image', aspectRatio: '1:1', fileId: 'f'.repeat(24) },
      ],
    };
    const { container } = render(<ProductStoryView composition={composition} />, { wrapper: TestWrapper });

    const square = await screen.findByTestId('product-story-image-tile-1x1');
    expect(square.querySelector('img')).toHaveAttribute('src', `https://files.test/${'f'.repeat(24)}`);
    expect(await screen.findByTestId('product-story-image-tile-4x5')).toBeInTheDocument();
    const tiles = [...container.querySelectorAll('[data-testid^="product-story-image-tile-"]')];
    expect(tiles.map(tile => tile.getAttribute('data-testid'))).toEqual([
      'product-story-image-tile-1x1',
      'product-story-image-tile-4x5',
    ]);
    expect(container.querySelector('video')).toBeNull();
  });

  it('shows carousel frames as a numbered strip in their order', async () => {
    const files = ['1', '2', '3'].map(digit => digit.repeat(24));
    const composition: StudioCompositionResponse = {
      ...base,
      deliverables: [
        { kind: 'image', aspectRatio: '4:5', fileId: files[1]!, order: 1 },
        { kind: 'image', aspectRatio: '4:5', fileId: files[2]!, order: 2 },
        { kind: 'image', aspectRatio: '4:5', fileId: files[0]!, order: 0 },
      ],
    };
    render(<ProductStoryView composition={composition} />, { wrapper: TestWrapper });

    const first = await screen.findByTestId('product-story-carousel-frame-1');
    expect(first).toHaveTextContent('Frame 1 of 3');
    expect(await screen.findByRole('img', { name: 'Frame 3 of 3' })).toHaveAttribute(
      'src',
      `https://files.test/${files[2]}`
    );
    const strip = screen.getByTestId('product-story-carousel');
    await waitFor(() =>
      expect([...strip.querySelectorAll('img')].map(image => image.getAttribute('src'))).toEqual(
        files.map(file => `https://files.test/${file}`)
      )
    );
  });

  it('renders with no deliverables or copy without crashing', () => {
    render(<ProductStoryView composition={base} />, { wrapper: TestWrapper });
    expect(screen.getByTestId('product-story-view')).toHaveTextContent('Acme Notes launch');
    expect(screen.queryByTestId('product-story-review-chip')).toBeNull();
    expect(screen.queryByTestId('product-story-deliverable-9x16')).toBeNull();
  });
});
