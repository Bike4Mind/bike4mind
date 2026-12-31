import React, { ReactNode } from 'react';
import { it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IChatHistoryItem } from '@bike4mind/common';

vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: () => ({ currentUser: { id: 'user-1', organizationId: 'org_42', showCreditsUsed: false } }),
}));
vi.mock('@client/app/contexts/UserSettingsContext', () => ({
  useUserSettings: () => ({ settings: { contextTelemetryLevel: 'basic' } }),
}));
vi.mock('@client/app/hooks/useNotebookContextFiles', () => ({
  useNotebookContextFiles: () => ({ addFilesToNotebookContext: vi.fn().mockResolvedValue(true) }),
}));
vi.mock('@client/app/contexts/SessionsContext', () => ({
  useSessions: () => ({ currentSession: null, setCurrentSession: vi.fn() }),
  useWorkBenchFiles: () => [],
  useWorkBenchActions: () => ({ setWorkBenchFiles: vi.fn() }),
}));
vi.mock('@client/app/contexts/LLMContext', () => {
  const state = { researchMode: { enabled: false }, setLLM: vi.fn() };
  return { useLLM: (selector: (s: typeof state) => unknown) => selector(state) };
});
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: vi.fn(() => vi.fn()) }),
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetSession: () => ({ data: undefined }),
  useForkSession: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSnipSession: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/quests', () => ({
  useGetQuest: () => ({ data: undefined, isLoading: false }),
  useUpdateQuest: () => Object.assign(vi.fn(), { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/fabFiles', () => ({ useGetFabFilesByQuestId: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/data/feedback', () => ({
  useGetFeedbackBySessionId: () => ({ data: [] }),
  feedbackSessionQueryKey: (sessionId: string, userId: string | undefined) => [
    'feedback',
    'session',
    sessionId,
    userId,
  ],
}));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ data: [] }),
  useLockedModels: () => ({ data: [{ id: 'locked-model', name: 'Locked Model' }] }),
}));
vi.mock('@client/app/hooks/data/settings', () => ({ useSettingsFromServer: () => ({ data: [] }) }));
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: vi.fn(), modal: null }),
}));
vi.mock('@client/app/hooks/useMessageEditMode', () => {
  const state = { triggerEdit: vi.fn() };
  return { useMessageEditMode: (selector: (s: typeof state) => unknown) => selector(state) };
});
vi.mock('@client/app/components/Session/PromptMetaInspector', () => {
  const state = { setPromptMeta: vi.fn() };
  return { usePromptMetaInspector: (selector: (s: typeof state) => unknown) => selector(state) };
});
vi.mock('@client/app/hooks/useSubscribeChatCompletion', () => ({ useSubscribeChatCompletion: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@client/app/utils/fabFileUtils', () => ({ saveContentAsFile: vi.fn() }));
vi.mock('@client/app/utils/publishApi', () => ({ replyPublisher: vi.fn(() => vi.fn()) }));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useSelectedAccount: (selector: (s: { selectedAccount: null }) => unknown) => selector({ selectedAccount: null }),
}));
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled: () => false }),
}));

vi.mock('@client/app/components/Session/PromptReplies', () => ({
  default: () => <div data-testid="reply-body-marker">the streaming answer</div>,
}));
// Stands in for the prompt's "Load image" approval, which lives in component state.
vi.mock('@client/app/components/Session/UserPrompt', async () => {
  const { useState } = await import('react');
  const MockUserPrompt = () => {
    const [loaded, setLoaded] = useState(false);
    return loaded ? (
      <span data-testid="prompt-image-loaded" />
    ) : (
      <button data-testid="prompt-image-load-btn" onClick={() => setLoaded(true)} />
    );
  };
  return { default: MockUserPrompt };
});
vi.mock('@client/app/components/Session/CopyTextButton', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/ToolsUsed', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AgentExecution/ReasoningDisclosure', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AgentExecution/AutoRouteBadge', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/ResearchModeResponseDisplay', () => ({ default: () => null }));
vi.mock('@client/app/components/ConfirmActionModal', () => ({ default: () => null }));
vi.mock('@client/app/components/BugReportModal', () => ({ default: () => null }));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('../common/DownloadMenu', () => ({ default: () => null, downloadFile: vi.fn() }));

import MessageContent from './MessageContent';

const appTheme = extendTheme({ ...getThemeConfig() });
const queryClient = new QueryClient();
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const message = {
  id: 'quest-2',
  prompt: 'look ![pic](/icons/Colored_Logo_Clean.svg) here',
  replies: ['an answer'],
  status: 'done',
} as unknown as IChatHistoryItem;

const turnAt = (index: number, totalMessages: number) => (
  <TestWrapper>
    <MessageContent
      sessionId="session-1"
      messageData={message}
      index={index}
      onDelete={vi.fn()}
      onPinToggle={vi.fn()}
      onSendMessage={vi.fn()}
      isLastMessage
      model="gpt-4o"
      totalMessages={totalMessages}
      canUseAdminTools={false}
    />
  </TestWrapper>
);

// The pinned-only filter hides earlier turns, which shifts a surviving turn's index in the list.
it('keeps a loaded prompt image when filtering moves the turn to another index', () => {
  const { rerender } = render(turnAt(1, 2));
  fireEvent.click(screen.getByTestId('prompt-image-load-btn'));
  expect(screen.getByTestId('prompt-image-loaded')).toBeInTheDocument();

  rerender(turnAt(0, 1));
  expect(screen.getByTestId('prompt-image-loaded')).toBeInTheDocument();

  rerender(turnAt(1, 2));
  expect(screen.getByTestId('prompt-image-loaded')).toBeInTheDocument();
});

// A margin here would escape Virtuoso's row and go unmeasured; ChatHistory pads the row instead.
it('puts no margin above a later turn, at any index', () => {
  const { container, rerender } = render(turnAt(0, 4));
  for (const index of [0, 1, 2, 3]) {
    rerender(turnAt(index, 4));
    const stack = container.querySelector('.message-content-stack') as HTMLElement;
    expect(getComputedStyle(stack).marginTop).toMatch(/^0(px)?$|^$/);
  }
});
