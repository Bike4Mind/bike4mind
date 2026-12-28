// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { KnowledgeType, SupportedFabFileMimeTypes } from '@bike4mind/common';
import type { IFabFileDocument } from '@bike4mind/common';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import FileBrowserItemActions from './ItemActions';

vi.mock('@client/app/hooks/data/tag', () => ({
  useGetFileTags: () => ({ data: [] }),
  useToggleTagToFiles: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useCloneFabFile: () => ({ mutateAsync: vi.fn() }),
  useDeleteFile: () => ({ mutateAsync: vi.fn() }),
  useUpdateFabFile: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useGetPresignedUrl: () => ({ mutateAsync: vi.fn() }),
  useAutoRenameFabFile: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useApplyAutoRenameFabFile: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => ({ confirm: vi.fn() }) }));
vi.mock('@client/app/contexts/UserContext', () => ({ useUser: () => ({ currentUser: null }) }));

const retry = vi.fn();
vi.mock('@client/app/hooks/data/useRetryVectorize', () => ({
  useRetryVectorize: () => ({ mutate: retry, isPending: false }),
}));

// Real i18next, so the test exercises its default interpolation escaping.
const i18n = i18next.createInstance();
void i18n.use(initReactI18next).init({
  lng: 'en',
  resources: { en: { translation: { file_browser: { file_actions_menu: 'Actions for {{name}}' } } } },
});

const appTheme = extendTheme({ ...getThemeConfig() });

const file = {
  id: 'f1',
  userId: 'u1',
  fileName: 'report.pdf',
  type: KnowledgeType.FILE,
  mimeType: SupportedFabFileMimeTypes.TXT_PLAIN,
} as IFabFileDocument;

const renderActions = (fileName: string, overrides?: Partial<IFabFileDocument>) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <I18nextProvider i18n={i18n}>
        <CssVarsProvider theme={appTheme}>
          <FileBrowserItemActions file={{ ...file, fileName, ...overrides }} onRename={vi.fn()} />
        </CssVarsProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );

describe('FileBrowserItemActions accessible name', () => {
  it('names the more-actions button after its file', () => {
    renderActions('report.pdf');

    const button = screen.getByTestId('file-browser-actions-menu-btn');
    expect(button).toHaveAttribute('aria-label', 'Actions for report.pdf');
    expect(screen.getByRole('button', { name: 'Actions for report.pdf' })).toBe(button);
  });

  it('keeps special characters in the file name unescaped', () => {
    renderActions('Q&A <draft>.pdf');

    expect(screen.getByTestId('file-browser-actions-menu-btn')).toHaveAttribute(
      'aria-label',
      'Actions for Q&A <draft>.pdf'
    );
  });
});

describe('FileBrowserItemActions on a searchable file', () => {
  it('does not offer a retry with no work to do when the file has a stale error', () => {
    renderActions('report.pdf', { vectorized: true, error: 'boom' });

    fireEvent.click(screen.getByTestId('file-browser-actions-menu-btn'));

    expect(screen.queryByText('Retry Vectorize')).not.toBeInTheDocument();
  });
});

describe('FileBrowserItemActions on a file short of vectors', () => {
  it('replaces Vectorize with a Retry that starts the repair directly', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <I18nextProvider i18n={i18n}>
          <CssVarsProvider theme={appTheme}>
            <FileBrowserItemActions file={{ ...file, chunkCount: 4, error: 'boom' }} onRename={vi.fn()} />
          </CssVarsProvider>
        </I18nextProvider>
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByTestId('file-browser-actions-menu-btn'));
    expect(screen.queryByText('Retry Vectorize')).toBeNull();
    fireEvent.click(screen.getByTestId('file-browser-retry-vectorize-item'));

    expect(retry).toHaveBeenCalledWith('f1');
  });
});
