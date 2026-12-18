import type { ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StudioCompositionBrief, StudioCompositionResponse, StudioCompositionTemplate } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import type { LibraryPickRequest } from './useLibraryPicker';

const h = vi.hoisted(() => ({
  saved: [] as StudioCompositionBrief[],
  pick: vi.fn(),
  upload: vi.fn(),
  reportDirty: vi.fn(),
}));

vi.mock('./useFieldAutosave', async () => {
  const { useState } = await import('react');
  return {
    useReportDirty: h.reportDirty,
    useFieldAutosave: (_id: string, _field: string, initial: StudioCompositionBrief) => {
      const [value, setValue] = useState(initial);
      return {
        value,
        status: { kind: 'saved' },
        set: (update: (current: StudioCompositionBrief) => StudioCompositionBrief) =>
          setValue(current => {
            const next = update(current);
            h.saved.push(next);
            return next;
          }),
      };
    },
  };
});
vi.mock('./useLibraryPicker', () => ({ useLibraryPicker: () => ({ pick: h.pick, picker: null }) }));
vi.mock('./LibraryThumb', () => ({
  default: ({ testId, onRemove }: { testId: string; onRemove?: () => void }) => (
    <button type="button" data-testid={testId} onClick={onRemove}>
      Remove
    </button>
  ),
}));
vi.mock('@client/app/utils/filesAPICalls', async importOriginal => ({
  ...(await importOriginal<typeof import('@client/app/utils/filesAPICalls')>()),
  createFabFileOnServerWithUpload: (...args: unknown[]) => h.upload(...args),
}));

import BriefPanel from './BriefPanel';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const PHOTO = 'a'.repeat(24);
const UPLOADED = 'b'.repeat(24);

const renderPanel = (template: StudioCompositionTemplate, brief: StudioCompositionBrief = {}) =>
  render(<BriefPanel composition={{ id: 'c'.repeat(24), template, brief } as StudioCompositionResponse} />, {
    wrapper: TestWrapper,
  });

const chooseFile = (file: File) =>
  fireEvent.change(screen.getByTestId('production-brief-product-photo-upload-input'), { target: { files: [file] } });

beforeEach(() => {
  vi.clearAllMocks();
  h.saved = [];
});

describe('BriefPanel', () => {
  it.each<StudioCompositionTemplate>(['ad_campaign', 'explainer'])(
    'gives a %s the ad brief: idea, audience, call to action and product photo',
    template => {
      renderPanel(template);
      expect(screen.getByTestId('production-brief-summary-input')).toBeInTheDocument();
      expect(screen.getByTestId('production-brief-audience-input')).toBeInTheDocument();
      expect(screen.getByTestId('production-brief-callToAction-input')).toBeInTheDocument();
      expect(screen.getByTestId('production-brief-product-photo-btn')).toBeInTheDocument();
      expect(screen.getByTestId('production-brief-product-photo-upload-btn')).toHaveTextContent(
        'Upload from this computer'
      );
      expect(screen.queryByTestId('production-brief-tone-input')).not.toBeInTheDocument();
      expect(screen.getByText('The idea')).toBeInTheDocument();
    }
  );

  it('gives a short film its premise and tone, without a call to action or product photo', () => {
    renderPanel('short_film', { summary: 'A keeper', tone: 'wistful' });
    expect(screen.getByText('Premise')).toBeInTheDocument();
    expect(screen.getByTestId('production-brief-summary-input')).toHaveValue('A keeper');
    expect(screen.getByTestId('production-brief-tone-input')).toHaveValue('wistful');
    expect(screen.queryByTestId('production-brief-audience-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('production-brief-callToAction-input')).not.toBeInTheDocument();
    expect(screen.queryByTestId('production-brief-product-photo-btn')).not.toBeInTheDocument();
  });

  it('saves a short film tone as it is typed and drops it when cleared', () => {
    renderPanel('short_film', { summary: 'A keeper' });
    fireEvent.change(screen.getByTestId('production-brief-tone-input'), { target: { value: 'tense' } });
    expect(h.saved.at(-1)).toEqual({ summary: 'A keeper', tone: 'tense' });
    fireEvent.change(screen.getByTestId('production-brief-tone-input'), { target: { value: '' } });
    expect(h.saved.at(-1)).toEqual({ summary: 'A keeper' });
  });

  it('places the Length field it is given', () => {
    render(
      <BriefPanel
        composition={{ id: 'c'.repeat(24), template: 'ad_campaign', brief: {} } as StudioCompositionResponse}
        length={<span data-testid="length-slot" />}
      />,
      { wrapper: TestWrapper }
    );
    expect(screen.getByTestId('length-slot')).toBeInTheDocument();
  });

  it('picks, replaces and removes an ad product photo from the Library', () => {
    renderPanel('ad_campaign');
    expect(screen.getByTestId('production-brief-product-photo-btn')).toHaveTextContent('Choose from Library');
    fireEvent.click(screen.getByTestId('production-brief-product-photo-btn'));
    const request: LibraryPickRequest = h.pick.mock.calls[0][0];
    expect(request.filter).toEqual({ mode: 'locked', type: 'image' });

    act(() => request.onPicked([]));
    expect(h.saved).toEqual([]);
    act(() => request.onPicked([{ id: PHOTO, fileName: 'shoe.png' } as never]));
    expect(h.saved.at(-1)).toEqual({ productFileId: PHOTO });
    expect(screen.getByTestId('production-brief-product-photo-btn')).toHaveTextContent('Replace');
    expect(screen.getByTestId('production-brief-product-photo-upload-btn')).toHaveTextContent('Upload a replacement');

    fireEvent.click(screen.getByTestId('production-brief-product-photo'));
    expect(h.saved.at(-1)).toEqual({});
  });

  it('uploads a product photo from this computer with progress and stores the new file', async () => {
    let finish: (file: { id: string; fileName: string }) => void = () => undefined;
    h.upload.mockImplementation(
      (_form: unknown, _file: File, _signal: AbortSignal, onProgress: (loaded: number, total: number) => void) =>
        new Promise(resolve => {
          onProgress(50, 100);
          finish = resolve;
        })
    );
    renderPanel('ad_campaign');
    chooseFile(new File(['x'], 'shoe.png', { type: 'image/png' }));

    expect(await screen.findByTestId('production-brief-product-photo-upload-progress')).toHaveTextContent('50%');
    expect(screen.getByTestId('production-brief-product-photo-btn')).toBeDisabled();
    expect(h.upload.mock.calls[0][0]).toMatchObject({ fileName: 'shoe.png', mimeType: 'image/png' });
    expect(h.reportDirty).toHaveBeenLastCalledWith('brief-product-photo', true);

    await act(async () => finish({ id: UPLOADED, fileName: 'shoe.png' }));
    await waitFor(() => expect(h.saved.at(-1)).toEqual({ productFileId: UPLOADED }));
    expect(screen.queryByTestId('production-brief-product-photo-upload-progress')).toBeNull();
    expect(h.reportDirty).toHaveBeenLastCalledWith('brief-product-photo', false);
  });

  it('refuses a file that is not a png, jpg or webp image', () => {
    renderPanel('ad_campaign');
    chooseFile(new File(['x'], 'notes.pdf', { type: 'application/pdf' }));
    expect(screen.getByTestId('production-brief-product-photo-upload-error')).toHaveTextContent('PNG, JPG or WebP');
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('shows the upload error in red and keeps the brief unchanged', async () => {
    h.upload.mockRejectedValue(new Error('Failed to upload fab file'));
    renderPanel('ad_campaign');
    chooseFile(new File(['x'], 'shoe.jpg', { type: 'image/jpeg' }));
    expect(await screen.findByTestId('production-brief-product-photo-upload-error')).toHaveTextContent(
      'Failed to upload fab file'
    );
    expect(h.saved).toEqual([]);
  });
});
