import React, { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { IChatHistoryItem } from '@bike4mind/common';

/**
 * The selection handler MessageContent hands the Research Mode display: what it stores on the
 * quest and which model and parameters it switches the composer to. The display itself is
 * replaced by a stub that captures its props, and the rest of MessageContent is mocked inert.
 */

const llm = vi.hoisted(() => ({
  state: {
    researchMode: { enabled: true, configurations: [] as unknown[] },
    setLLM: vi.fn(),
  },
}));
const captured = vi.hoisted(() => ({ props: undefined as Record<string, unknown> | undefined }));
const updateQuest = vi.hoisted(() => ({ mutateAsync: vi.fn() }));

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
  const useLLM = (selector: (s: typeof llm.state) => unknown) => selector(llm.state);
  useLLM.getState = () => ({ ...llm.state, setResearchMode: vi.fn() });
  return { useLLM };
});
vi.mock('@client/app/contexts/WebsocketContext', () => ({
  useWebsocket: () => ({ subscribeToAction: vi.fn(() => vi.fn()) }),
}));
vi.mock('@client/app/hooks/useWorkspaceTargets', () => ({
  surfaceRouteExists: () => true,
  useWorkspacePresenter: () => vi.fn(),
  useWorkspaceTargets: () => ({ current: undefined, copyTargets: [], moveTargets: [] }),
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetSession: () => ({ data: undefined }),
  useForkSession: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useSnipSession: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/quests', () => ({
  useGetQuest: () => ({ data: undefined, isLoading: false }),
  useUpdateQuest: () => ({ mutate: vi.fn(), mutateAsync: updateQuest.mutateAsync, isPending: false }),
}));
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useGetFabFilesByQuestId: () => ({ data: [] }),
}));
vi.mock('@client/app/hooks/data/feedback', () => ({
  useGetFeedbackBySessionId: () => ({ data: [], isLoading: false }),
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
vi.mock('@client/app/hooks/data/settings', () => ({
  useSettingsFromServer: () => ({ data: [] }),
}));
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
vi.mock('@client/app/hooks/useSubscribeChatCompletion', () => ({
  useSubscribeChatCompletion: vi.fn(),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock('@client/app/utils/fabFileUtils', () => ({
  saveContentAsFile: vi.fn(),
}));
vi.mock('@client/app/utils/publishApi', () => ({
  replyPublisher: vi.fn(() => vi.fn()),
  findPublishedByReply: vi.fn(),
}));
vi.mock('@client/app/components/Credits/AccountSelector', () => ({
  useSelectedAccount: (selector: (s: { selectedAccount: null }) => unknown) => selector({ selectedAccount: null }),
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@client/app/utils/copyToClipboard', () => ({ copyTextWithToast: vi.fn() }));
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled: () => false }),
}));

vi.mock('@client/app/components/Session/PromptReplies', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/UserPrompt', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/CopyTextButton', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/ToolsUsed', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AgentExecution/ReasoningDisclosure', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AgentExecution/AutoRouteBadge', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/ResearchModeResponseDisplay', () => ({
  default: (props: Record<string, unknown>) => {
    captured.props = props;
    return null;
  },
}));
vi.mock('@client/app/components/ConfirmActionModal', () => ({ default: () => null }));
vi.mock('@client/app/components/BugReportModal', () => ({ default: () => null }));
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('../common/DownloadMenu', () => ({
  default: () => null,
  downloadFile: vi.fn(),
  ReplyDownloadMenuItems: () => null,
}));
vi.mock('../common/BottomSheet', () => ({
  default: () => null,
  BottomSheetHeader: () => null,
}));

import MessageContent from './MessageContent';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const turn = {
  id: 'quest-1',
  prompt: 'Compare',
  status: 'done',
  replies: [],
  researchModeResults: [
    { configurationId: 'cfg-a', success: true, response: 'From A', model: 'gemini-neon' },
    { configurationId: 'cfg-b', success: true, response: 'From B', model: 'sol-6-2' },
    {
      configurationId: 'cfg-c',
      success: true,
      response: 'From C',
      model: 'gemini-neon',
      parameters: { temperature: 0.5, maxTokens: 300, topP: 0.7, frequencyPenalty: 0.1 },
    },
  ],
} as unknown as IChatHistoryItem;

const configuration = (id: string, model: string, temperature: number) => ({
  id,
  enabled: true,
  model,
  parameters: { temperature, maxTokens: 900, topP: 0.8 },
});

type SelectHandler = (
  configId: string,
  response: string,
  modelInfo: { model?: string; label?: string }
) => Promise<void>;

async function select(configurations: unknown[], ...args: Parameters<SelectHandler>) {
  llm.state.researchMode = { enabled: true, configurations };
  render(
    <TestWrapper>
      <MessageContent
        sessionId="session-1"
        messageData={turn}
        index={0}
        onDelete={vi.fn()}
        onPinToggle={vi.fn()}
        onSendMessage={vi.fn() as never}
        isLastMessage
        model="gpt-4o"
        totalMessages={1}
        canUseAdminTools={false}
      />
    </TestWrapper>
  );
  const onSelectResponse = captured.props?.onSelectResponse as SelectHandler;
  await act(async () => onSelectResponse(...args));
  return llm.state.setLLM.mock.calls.at(-1)?.[0] as Record<string, unknown>;
}

beforeEach(() => {
  captured.props = undefined;
  llm.state.setLLM.mockReset();
  updateQuest.mutateAsync.mockReset().mockResolvedValue(undefined);
});

describe('MessageContent Research Mode selection', () => {
  it('stores the chosen response on the quest', async () => {
    await select([], 'cfg-a', 'From A', { model: 'gemini-neon', label: 'Gemini Neon' });
    expect(updateQuest.mutateAsync).toHaveBeenCalledWith({
      sessionId: 'session-1',
      id: 'quest-1',
      update: { reply: 'From A', replies: ['From A'] },
    });
  });

  it('switches to the stored model with the parameters of the configuration found by id', async () => {
    const update = await select(
      [configuration('cfg-b', 'gemini-neon', 0.9), configuration('cfg-a', 'gemini-neon', 0.2)],
      'cfg-a',
      'From A',
      { model: 'gemini-neon', label: 'Gemini Neon' }
    );
    expect(update).toMatchObject({
      researchMode: { enabled: false },
      model: 'gemini-neon',
      temperature: 0.2,
      max_tokens: 900,
      top_p: 0.8,
    });
  });

  it('switches to the stored model with no parameters when that configuration now names another model', async () => {
    const update = await select([configuration('cfg-a', 'grok-x', 0.2)], 'cfg-a', 'From A', {
      model: 'gemini-neon',
      label: 'Gemini Neon',
    });
    expect(update.model).toBe('gemini-neon');
    expect(update).not.toHaveProperty('temperature');
    expect(update).not.toHaveProperty('max_tokens');
    expect(update).not.toHaveProperty('top_p');
  });

  it("takes no other configuration's parameters for a result whose configuration is gone", async () => {
    const update = await select([configuration('cfg-other', 'sol-6-2', 0.4)], 'cfg-b', 'From B', {
      model: 'sol-6-2',
      label: 'Sol 6.2',
    });
    expect(update.model).toBe('sol-6-2');
    expect(update).not.toHaveProperty('temperature');
  });

  it('applies the configuration found by id for an old result saved without its model', async () => {
    const update = await select([configuration('cfg-a', 'grok-x', 0.3)], 'cfg-a', 'From A', { label: 'grok' });
    expect(update).not.toHaveProperty('model');
    expect(update).toMatchObject({ temperature: 0.3 });
  });

  it.each([
    ['still names the model', [configuration('cfg-c', 'gemini-neon', 0.9)]],
    ['is gone', []],
  ])(
    'applies the settings stored on the result while its configuration %s, whatever that now sets',
    async (_, configurations) => {
      const update = await select(configurations, 'cfg-c', 'From C', { model: 'gemini-neon', label: 'Gemini Neon' });
      expect(update).toMatchObject({
        model: 'gemini-neon',
        temperature: 0.5,
        max_tokens: 300,
        top_p: 0.7,
        frequency_penalty: 0.1,
      });
    }
  );
});
