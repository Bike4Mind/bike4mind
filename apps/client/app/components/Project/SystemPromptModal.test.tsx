import { fireEvent, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { IProjectDocument } from '@bike4mind/common';
import { describe, expect, it, vi } from 'vitest';
import { fabFileKeys } from '@client/app/hooks/data/fabFileKeys';
import { getThemeConfig } from '@client/app/utils/themes';
import { SystemPrompts } from './SystemPromptModal';

vi.mock('@client/app/hooks/data/projects', () => ({
  useAddSystemPromptsToProject: () => ({ mutate: vi.fn(), isPending: false }),
  useToggleSystemPrompt: () => ({ mutate: vi.fn() }),
  useRemoveSystemPromptsFromProject: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock('@client/app/hooks/data/fabFiles', () => ({ useGetFabFile: () => ({ data: undefined }) }));
vi.mock('@client/app/hooks/useConfirmation', () => ({ useConfirmation: () => vi.fn() }));
vi.mock('@client/app/components/Files/EmbeddedFileBrowser', () => ({ default: () => null }));
vi.mock('@client/app/utils/fabFileUtils', () => ({ GetFileIcon: () => null }));
vi.mock('@client/app/utils/filesAPICalls', () => ({
  createFabFileOnServerWithUpload: vi.fn().mockResolvedValue({ id: 'new-file' }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../Knowledge/DragDropInput', () => ({ default: () => null }));
vi.mock('../Knowledge/KnowledgeModal', () => ({ useKnowledgeModal: () => vi.fn() }));

const theme = extendTheme({ ...getThemeConfig() });

describe('Project system prompts upload', () => {
  it('marks cached file search lists stale', async () => {
    const listKey = fabFileKeys.searchPaginated({ page: 1 });
    const queryClient = new QueryClient();
    queryClient.setQueryData(listKey, { data: [], total: 0 });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <CssVarsProvider theme={theme}>
          <SystemPrompts project={{ id: 'p1', systemPrompts: [] } as unknown as IProjectDocument} />
        </CssVarsProvider>
      </QueryClientProvider>
    );

    const file = new File(['hello'], 'prompt.md', { type: 'text/markdown' });
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    await waitFor(() => expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true));
  });
});
