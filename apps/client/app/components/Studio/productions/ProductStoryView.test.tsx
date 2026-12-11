import type { ReactNode } from 'react';
import { render, screen } from '@testing-library/react';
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
        { aspectRatio: '9:16', fileId: 'a'.repeat(24), posterFileId: 'b'.repeat(24), durationMs: 20_000 },
        { aspectRatio: '16:9', fileId: 'd'.repeat(24), durationMs: 20_000 },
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

  it('renders with no deliverables or copy without crashing', () => {
    render(<ProductStoryView composition={base} />, { wrapper: TestWrapper });
    expect(screen.getByTestId('product-story-view')).toHaveTextContent('Acme Notes launch');
    expect(screen.queryByTestId('product-story-review-chip')).toBeNull();
    expect(screen.queryByTestId('product-story-deliverable-9x16')).toBeNull();
  });
});
