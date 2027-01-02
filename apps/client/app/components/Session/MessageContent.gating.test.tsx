import React, { ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import { type IChatHistoryItem } from '@bike4mind/common';

/**
 * Gating coverage for the per-reply "Send to Data Lake" menu item: it must be
 * hidden when EnableDataLakes is off (otherwise it opens the app-level modal
 * into a dead-end empty state), and stay functional when the feature is on.
 *
 * MessageContent is a heavy component; everything around the actions menu is
 * mocked to a stub so the test exercises only the real menu markup.
 */

const mocks = vi.hoisted(() => ({
  showCreditsUsed: true as boolean | undefined,
  serverSettings: [] as Array<{ settingName: string; settingValue: unknown }>,
  sessionFeedback: [] as Array<{ questId?: string }>,
  sessionFeedbackLoading: false,
  sourceSession: undefined as Record<string, unknown> | undefined,
}));

// --- context / data hooks -------------------------------------------------
vi.mock('@client/app/contexts/UserContext', () => ({
  // organizationId is the org the server (checkScopePermission) will accept a Team publish for;
  // the Team option is gated on the selected org matching it.
  useUser: (select?: (state: unknown) => unknown) => {
    const state = {
      currentUser: { id: 'user-1', organizationId: 'org_42', showCreditsUsed: mocks.showCreditsUsed },
    };
    return select ? select(state) : state;
  },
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
const workspaceTargets = vi.hoisted(() => ({
  value: { current: undefined, copyTargets: [], moveTargets: [] } as Record<string, unknown>,
}));
// Shared so a test can follow a fork from the mutation to where the user is sent.
const forkFlow = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  navigate: vi.fn(),
  present: vi.fn((surface: unknown) => surface),
}));
vi.mock('@client/app/hooks/useWorkspaceTargets', () => ({
  surfaceRouteExists: () => true,
  useWorkspacePresenter: () => forkFlow.present,
  useWorkspaceTargets: () => workspaceTargets.value,
}));
vi.mock('@client/app/hooks/data/sessions', () => ({
  useGetSession: () => ({ data: mocks.sourceSession }),
  useForkSession: () => ({ mutateAsync: forkFlow.mutateAsync, isPending: false }),
  useSnipSession: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/quests', () => ({
  useGetQuest: () => ({ data: undefined, isLoading: false }),
  useUpdateQuest: () => Object.assign(vi.fn(), { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock('@client/app/hooks/data/fabFiles', () => ({
  useGetFabFilesByQuestId: () => ({ data: [] }),
}));
vi.mock('@client/app/hooks/data/feedback', () => ({
  useGetFeedbackBySessionId: () => ({ data: mocks.sessionFeedback, isLoading: mocks.sessionFeedbackLoading }),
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
  useSettingsFromServer: () => ({ data: mocks.serverSettings }),
}));
// Capturable across renders so the share-wiring tests can assert the exact options
// handleShareReply passes (esp. whether orgOption is supplied).
const publishAndShareSpy = vi.fn();
vi.mock('@client/app/hooks/usePublishShare', () => ({
  usePublishShare: () => ({ publishAndShare: publishAndShareSpy, modal: null }),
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
  useNavigate: () => forkFlow.navigate,
}));

// --- utils with API/server dependencies ------------------------------------
vi.mock('@client/app/utils/fabFileUtils', () => ({
  saveContentAsFile: vi.fn(),
}));
vi.mock('@client/app/utils/publishApi', () => ({
  replyPublisher: vi.fn(() => vi.fn()),
  findPublishedByReply: vi.fn(),
}));
// Mutable so a test can flip between personal (null) and an active org account.
let selectedAccountValue: { id: string; name: string; personal: boolean } | null = null;
vi.mock('@client/app/components/Credits/selectedAccountStore', () => ({
  useSelectedAccount: (selector: (s: { selectedAccount: typeof selectedAccountValue }) => unknown) =>
    selector({ selectedAccount: selectedAccountValue }),
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@client/app/utils/copyToClipboard', () => ({ copyTextWithToast: vi.fn() }));

// --- heavy child components (not under test) --------------------------------
vi.mock('@client/app/components/Session/ModelTrialAction', () => ({
  ModelTrialAction: () => <div data-testid="model-trial-action" />,
}));
vi.mock('@client/app/components/Session/PromptReplies', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/UserPrompt', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/CopyTextButton', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/ToolsUsed', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AgentExecution/ReasoningDisclosure', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/AgentExecution/AutoRouteBadge', () => ({ default: () => null }));
vi.mock('@client/app/components/Session/ResearchModeResponseDisplay', () => ({ default: () => null }));
// Only the fork confirmation is driven by these tests; every other confirmation stays inert.
vi.mock('@client/app/components/ConfirmActionModal', () => ({
  default: ({ className, onGoForward }: { className?: string; onGoForward: () => void }) =>
    className === 'session-middle-fork-modal' ? (
      <button data-testid="fork-confirm-mock" onClick={onGoForward}>
        confirm fork
      </button>
    ) : null,
}));
vi.mock('@client/app/components/BugReportModal', () => ({
  default: ({
    open,
    sessionId,
    questId,
    onSubmitted,
  }: {
    open: boolean;
    sessionId?: string;
    questId?: string;
    onSubmitted?: () => void;
  }) => (open ? <BugReportModalMock sessionId={sessionId} questId={questId} onSubmitted={onSubmitted} /> : null),
}));
// Holds a draft in local state, as the real modal does, so a remount shows up as a lost draft.
function BugReportModalMock({
  sessionId,
  questId,
  onSubmitted,
}: {
  sessionId?: string;
  questId?: string;
  onSubmitted?: () => void;
}) {
  const [draft, setDraft] = React.useState('');
  return (
    <div data-testid="bug-report-modal-mock" data-session-id={sessionId} data-quest-id={questId}>
      <input data-testid="bug-report-modal-mock-draft" value={draft} onChange={e => setDraft(e.target.value)} />
      <button data-testid="bug-report-modal-mock-submit" onClick={onSubmitted}>
        submit
      </button>
    </div>
  );
}
vi.mock('@client/app/components/ProfileModal/ContentPreviewModal', () => ({ default: () => null }));
vi.mock('../common/DownloadMenu', () => ({
  default: () => null,
  downloadFile: vi.fn(),
  ReplyDownloadMenuItems: () => (
    <>
      <li role="menuitem">Markdown</li>
      <li role="menuitem">DOCX</li>
    </>
  ),
}));
// Joy keeps a closing Drawer mounted until its exit transition ends, which jsdom never runs: render
// the sheet's content only while it is open.
vi.mock('../common/BottomSheet', () => ({
  default: ({ open, children }: { open: boolean; children: React.ReactNode }) => (open ? <div>{children}</div> : null),
  BottomSheetHeader: ({ title, onBack, backTestId }: { title: string; onBack: () => void; backTestId?: string }) => (
    <button data-testid={backTestId} onClick={onBack}>
      {title}
    </button>
  ),
}));

// --- the flag under test ----------------------------------------------------
// Default (flag on) is established in beforeEach; tests override per-case.
const isFeatureEnabled = vi.fn();
vi.mock('@client/app/hooks/useAdminSettingsCache', () => ({
  useAdminSettingsCache: () => ({ isFeatureEnabled }),
}));

import { useSendToDataLakeStore } from '@client/app/stores/useSendToDataLakeStore';
import { replyPublisher, findPublishedByReply } from '@client/app/utils/publishApi';
import { copyTextWithToast } from '@client/app/utils/copyToClipboard';
import MessageContent from './MessageContent';
import { SessionReadOnlyProvider } from './SessionReadOnlyContext';
import { premiumWorkspaceSurfaces } from '@client/__tests__/fixtures/workspaceSurfaces';

vi.mock(
  '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated',
  () => import('@client/__tests__/fixtures/workspaceSurfaces')
);

const replyPublisherMock = replyPublisher as unknown as ReturnType<typeof vi.fn>;

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children, queryClient }: { children: ReactNode; queryClient?: QueryClient }) => (
  <QueryClientProvider client={queryClient ?? new QueryClient()}>
    <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
  </QueryClientProvider>
);

const messageData = {
  id: 'quest-1',
  prompt: 'hello',
  replies: ['a reply worth saving'],
  status: 'done',
} as unknown as IChatHistoryItem;

// Accepts an explicit queryClient so a test can spy on it (e.g. asserting invalidateQueries is
// called with the right key) rather than only observing DOM effects.
function renderMessageContent(
  data: IChatHistoryItem = messageData,
  queryClient?: QueryClient,
  {
    onSendMessage = vi.fn(),
    isLastMessage = false,
    readOnly = false,
  }: { onSendMessage?: (...args: never[]) => Promise<void>; isLastMessage?: boolean; readOnly?: boolean } = {}
) {
  render(
    <TestWrapper queryClient={queryClient}>
      <SessionReadOnlyProvider readOnly={readOnly}>
        <MessageContent
          sessionId="session-1"
          messageData={data}
          index={0}
          onDelete={vi.fn()}
          onPinToggle={vi.fn()}
          onSendMessage={onSendMessage as never}
          isLastMessage={isLastMessage}
          model="gpt-4o"
          totalMessages={1}
          canUseAdminTools={false}
        />
      </SessionReadOnlyProvider>
    </TestWrapper>
  );
}

function renderAndOpenActionsMenu() {
  renderMessageContent();
  fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
}

// Publish-and-share is a top-level button in the action bar, not a menu item, so
// no dropdown has to be opened first.
function renderAndClickPublishShare(data: IChatHistoryItem = messageData) {
  renderMessageContent(data);
  fireEvent.click(screen.getByTestId('message-publish-share-btn'));
}

beforeEach(() => {
  mocks.showCreditsUsed = true;
  mocks.serverSettings = [];
  mocks.sessionFeedback = [];
  mocks.sessionFeedbackLoading = false;
  localStorage.clear();
});

describe('MessageContent actions menu - EnableDataLakes gating', () => {
  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
    useSendToDataLakeStore.setState({ isOpen: false });
  });

  it('shows the Send to Data Lake item when the feature is on', () => {
    renderAndOpenActionsMenu();

    expect(screen.getByTestId('message-send-to-datalake')).toBeInTheDocument();
  });

  it('hides the Send to Data Lake item when the feature is off', () => {
    isFeatureEnabled.mockImplementation((key: string) => key !== 'EnableDataLakes');

    renderAndOpenActionsMenu();

    expect(screen.queryByTestId('message-send-to-datalake')).not.toBeInTheDocument();
  });

  it('keeps the neighboring actions available when the feature is off', () => {
    isFeatureEnabled.mockImplementation((key: string) => key !== 'EnableDataLakes');

    renderAndOpenActionsMenu();

    // Delete sits right after the gated item; the items above it must survive too.
    expect(screen.getByText('Delete')).toBeInTheDocument();
    expect(screen.getByText('Toggle Code View')).toBeInTheDocument();
    expect(screen.getByText(/^Save as/)).toBeInTheDocument();
  });

  it('still opens the Send to Data Lake modal from the item when the feature is on', () => {
    renderAndOpenActionsMenu();

    fireEvent.click(screen.getByTestId('message-send-to-datalake'));

    expect(useSendToDataLakeStore.getState().isOpen).toBe(true);
  });
});

describe('MessageContent share reply - org (Team) visibility wiring', () => {
  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
    publishAndShareSpy.mockReset();
    vi.mocked(findPublishedByReply).mockReset();
    replyPublisherMock.mockReset();
    replyPublisherMock.mockReturnValue(vi.fn());
    selectedAccountValue = null;
  });

  it('offers the Team option and publishes org-scoped when an org account is active', async () => {
    selectedAccountValue = { id: 'org_42', name: 'Acme', personal: false };
    renderAndClickPublishShare();

    await waitFor(() => expect(publishAndShareSpy).toHaveBeenCalledTimes(1));
    // The dialog is told to offer Team, and the publisher is built with the org id so a Team
    // pick lands an org-tier page.
    expect(publishAndShareSpy.mock.calls[0][0]).toMatchObject({
      orgOption: { label: 'Team', hint: 'Members of Acme' },
    });
    expect(replyPublisherMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: 'org_42' }));
  });

  it('reopening share on a published reply looks up its existing publication by reply id', async () => {
    renderAndClickPublishShare();

    await waitFor(() => expect(publishAndShareSpy).toHaveBeenCalledTimes(1));
    const { resolvePublished } = publishAndShareSpy.mock.calls[0][0];
    expect(findPublishedByReply).not.toHaveBeenCalled();
    await resolvePublished();
    expect(findPublishedByReply).toHaveBeenCalledWith('quest-1');
  });

  it('omits the Team option in a personal account context', async () => {
    selectedAccountValue = null;
    renderAndClickPublishShare();

    await waitFor(() => expect(publishAndShareSpy).toHaveBeenCalledTimes(1));
    expect(publishAndShareSpy.mock.calls[0][0].orgOption).toBeUndefined();
    expect(replyPublisherMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: undefined }));
  });

  it("omits Team when the selected org is NOT the user's publishable org (multi-org member)", async () => {
    // The account switcher lists every org the user belongs to, but checkScopePermission only
    // accepts a Team publish for user.organizationId. Selecting a different (still valid) org must
    // not offer Team, or the publish would 403.
    selectedAccountValue = { id: 'org_OTHER', name: 'Other Org', personal: false };
    renderAndClickPublishShare();

    await waitFor(() => expect(publishAndShareSpy).toHaveBeenCalledTimes(1));
    expect(publishAndShareSpy.mock.calls[0][0].orgOption).toBeUndefined();
    expect(replyPublisherMock).toHaveBeenCalledWith(expect.objectContaining({ orgId: undefined }));
  });
});

describe('MessageContent publish-and-share - visible action-bar button', () => {
  // The action used to be buried in the "More options" dropdown and users never found it.
  // It now sits in the always-visible action bar, and must NOT also be in the menu.
  const emptyReplyMessageData = {
    id: 'quest-2',
    prompt: 'hello',
    replies: [],
    status: 'done',
  } as unknown as IChatHistoryItem;

  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
    publishAndShareSpy.mockReset();
    replyPublisherMock.mockReset();
    replyPublisherMock.mockReturnValue(vi.fn());
    selectedAccountValue = null;
  });

  it('renders the button without opening any menu', () => {
    renderMessageContent();

    const button = screen.getByTestId('message-publish-share-btn');
    expect(button).toBeInTheDocument();
    // Icon-only, so the accessible name is what carries the label.
    expect(button).toHaveAccessibleName('Publish & Share');
  });

  it('hides the button when the reply has no shareable content', () => {
    renderMessageContent(emptyReplyMessageData);

    expect(screen.queryByTestId('message-publish-share-btn')).not.toBeInTheDocument();
  });

  it('invokes the share flow on click', async () => {
    renderAndClickPublishShare();

    await waitFor(() => expect(publishAndShareSpy).toHaveBeenCalledTimes(1));
    expect(replyPublisherMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1', messageId: 'quest-1' })
    );
  });

  it('no longer duplicates the action inside the More options menu', () => {
    renderAndOpenActionsMenu();

    expect(screen.queryByTestId('message-share-reply')).not.toBeInTheDocument();
  });

  // The action bar is duplicated for the narrow layout, so the mobile copy needs its own
  // coverage - the desktop assertions above cannot catch a miss there.
  describe('mobile action bar', () => {
    const desktopWidth = window.innerWidth;

    beforeEach(() => {
      // MessageContent reads window.innerWidth on mount to pick the layout.
      Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true, writable: true });
    });

    afterEach(() => {
      Object.defineProperty(window, 'innerWidth', { value: desktopWidth, configurable: true, writable: true });
    });

    // Phones keep only More options and Copy in the row; sharing is in the actions sheet.
    it('offers sharing in the actions sheet and wires it to the share flow', async () => {
      renderMessageContent();
      expect(document.querySelector('.action-buttons-mobile')).not.toBeNull();
      expect(screen.queryByTestId('message-publish-share-btn')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
      fireEvent.click(screen.getByTestId('message-menu-share'));

      await waitFor(() => expect(publishAndShareSpy).toHaveBeenCalledTimes(1));
    });

    it('leaves sharing out of the sheet when the reply has no shareable content', () => {
      renderMessageContent(emptyReplyMessageData);
      fireEvent.click(screen.getByTestId('message-actions-menu-btn'));

      expect(screen.queryByTestId('message-menu-share')).not.toBeInTheDocument();
    });
  });
});

describe('MessageContent report action - persistent affordance (#1869)', () => {
  // The control used to be buried in the "More options" dropdown (see the issue's own
  // description of it going unfound there). It now sits in the always-visible action bar, and
  // must NOT also be in the menu.
  it('renders the persistent Report button without opening any menu', () => {
    renderMessageContent();

    expect(screen.getByTestId('message-report-btn')).toBeInTheDocument();
  });

  it('no longer duplicates the action inside the More options menu', () => {
    renderAndOpenActionsMenu();

    expect(screen.queryByText('Report')).not.toBeInTheDocument();
  });

  it('opens the report modal for the current session and message on click', () => {
    renderMessageContent();

    fireEvent.click(screen.getByTestId('message-report-btn'));

    const modal = screen.getByTestId('bug-report-modal-mock');
    expect(modal).toHaveAttribute('data-session-id', 'session-1');
    expect(modal).toHaveAttribute('data-quest-id', 'quest-1');
  });

  it('leaves the report button unannotated when this message has no feedback on record', () => {
    mocks.sessionFeedback = [];

    renderMessageContent();

    // The reported state lives on the button itself; the tooltip title is its
    // accessible name, so that is what says which state it is in.
    expect(screen.getByTestId('message-report-btn')).toHaveAccessibleName('Report an issue with this message');
  });

  it('marks the report button when this message has a recorded report', () => {
    mocks.sessionFeedback = [{ questId: 'quest-1' }];

    renderMessageContent();

    expect(screen.getByTestId('message-report-btn')).toHaveAccessibleName('You already reported this message');
  });

  it('rests a reported message on the word, with the actions behind hover', () => {
    mocks.sessionFeedback = [{ questId: 'quest-1' }];

    renderMessageContent();

    expect(screen.getByTestId('message-reported-badge')).toHaveTextContent('Reported');
  });

  it('shows no reported word when this message has no feedback on record', () => {
    mocks.sessionFeedback = [];

    renderMessageContent();

    expect(screen.queryByTestId('message-reported-badge')).not.toBeInTheDocument();
  });

  it('does not annotate a message that was not itself reported', () => {
    mocks.sessionFeedback = [{ questId: 'some-other-quest' }];

    renderMessageContent();

    expect(screen.getByTestId('message-report-btn')).toHaveAccessibleName('Report an issue with this message');
  });

  // A send that failed leaves the bubble on its optimistic id with status 'done', so the action
  // row renders for a message the server has no row for. Sending that id as `questId` is a claim
  // resolveFeedbackContext drops on the floor; the report is a notebook-level one, and the button
  // has to say so rather than promising a per-message annotation that can never appear.
  const optimisticMessageData = {
    id: 'optimistic-quest-abc',
    prompt: 'hello',
    replies: ['**Error:** something went wrong'],
    status: 'done',
  } as unknown as IChatHistoryItem;

  it('sends no questId for a message that was never persisted', () => {
    renderMessageContent(optimisticMessageData);

    fireEvent.click(screen.getByTestId('message-report-btn'));

    const modal = screen.getByTestId('bug-report-modal-mock');
    expect(modal).toHaveAttribute('data-session-id', 'session-1');
    expect(modal).not.toHaveAttribute('data-quest-id');
  });

  it('labels the report as notebook-level on a message that was never persisted', () => {
    renderMessageContent(optimisticMessageData);

    expect(screen.getByTestId('message-report-btn')).toHaveAttribute(
      'aria-label',
      'Report an issue with this notebook'
    );
  });

  it('never annotates an unpersisted message, even if the session carries a matching report', () => {
    mocks.sessionFeedback = [{ questId: 'optimistic-quest-abc' }];

    renderMessageContent(optimisticMessageData);

    expect(screen.getByTestId('message-report-btn')).toHaveAccessibleName('Report an issue with this notebook');
  });

  it('invalidates the session-scoped feedback cache once the modal reports a successful submit', () => {
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    renderMessageContent(messageData, queryClient);

    fireEvent.click(screen.getByTestId('message-report-btn'));
    fireEvent.click(screen.getByTestId('bug-report-modal-mock-submit'));

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['feedback', 'session', 'session-1', 'user-1'] });
  });

  it('keeps the open report draft when the window crosses the phone breakpoint', () => {
    const desktopWidth = window.innerWidth;
    try {
      renderMessageContent();
      fireEvent.click(screen.getByTestId('message-report-btn'));
      fireEvent.change(screen.getByTestId('bug-report-modal-mock-draft'), { target: { value: 'wrong answer' } });

      Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true, writable: true });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      expect(document.querySelector('.action-buttons-mobile')).not.toBeNull();
      expect(screen.getByTestId('bug-report-modal-mock-draft')).toHaveValue('wrong answer');

      Object.defineProperty(window, 'innerWidth', { value: desktopWidth, configurable: true, writable: true });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });

      expect(document.querySelector('.action-buttons-web')).not.toBeNull();
      expect(screen.getByTestId('bug-report-modal-mock-draft')).toHaveValue('wrong answer');
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: desktopWidth, configurable: true, writable: true });
    }
  });

  describe('mobile action bar', () => {
    const desktopWidth = window.innerWidth;

    beforeEach(() => {
      Object.defineProperty(window, 'innerWidth', { value: 500, configurable: true, writable: true });
    });

    afterEach(() => {
      Object.defineProperty(window, 'innerWidth', { value: desktopWidth, configurable: true, writable: true });
    });

    // Phones trade the persistent button for a Report entry in the actions sheet; a reported
    // answer still shows its orange mark in the row.
    it('offers Report in the actions sheet and opens the report modal from it', () => {
      renderMessageContent();
      expect(document.querySelector('.action-buttons-mobile')).not.toBeNull();
      expect(screen.queryByTestId('message-report-btn')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
      fireEvent.click(screen.getByTestId('message-menu-report'));

      expect(screen.getByTestId('bug-report-modal-mock-submit')).toBeInTheDocument();
    });

    it('keeps the reported mark in the row once the answer is reported', () => {
      mocks.sessionFeedback = [{ questId: 'quest-1' }];
      renderMessageContent();

      expect(screen.getByTestId('message-report-btn')).toBeInTheDocument();
    });

    it('closes the sheet once an action is picked', async () => {
      renderMessageContent();
      fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
      fireEvent.click(screen.getByTestId('message-menu-report'));

      await waitFor(() => expect(screen.queryByTestId('message-menu-report')).not.toBeInTheDocument());
    });

    it('opens the download formats inside the sheet, with a way back', () => {
      renderMessageContent();
      fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
      fireEvent.click(screen.getByTestId('message-menu-download'));

      expect(screen.getByText('Markdown')).toBeInTheDocument();
      expect(screen.getByText('DOCX')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('message-actions-back-btn'));
      expect(screen.getByTestId('message-menu-download')).toBeInTheDocument();
    });
  });
});

describe('MessageContent correct-and-retry (#1871)', () => {
  const unpersisted = { ...messageData, id: 'optimistic-quest-abc' } as unknown as IChatHistoryItem;
  const stillRunning = { ...messageData, status: 'running' } as unknown as IChatHistoryItem;
  const noAnswer = { ...messageData, replies: [], reply: undefined } as unknown as IChatHistoryItem;

  const openComposer = (data: IChatHistoryItem, onSendMessage = vi.fn()) => {
    renderMessageContent(data, undefined, { onSendMessage });
    fireEvent.click(screen.getByTestId('message-correct-retry-btn'));
    return onSendMessage;
  };

  it('offers the affordance on an answered, persisted turn', () => {
    renderMessageContent();

    expect(screen.getByTestId('message-correct-retry-btn')).toBeInTheDocument();
  });

  it('opens the inline composer beneath the message rather than a modal', () => {
    renderMessageContent();
    expect(screen.queryByTestId('message-correction-composer')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('message-correct-retry-btn'));

    expect(screen.getByTestId('message-correction-composer')).toBeInTheDocument();
  });

  it('closes the composer when the button is clicked again', () => {
    renderMessageContent();
    fireEvent.click(screen.getByTestId('message-correct-retry-btn'));
    fireEvent.click(screen.getByTestId('message-correct-retry-btn'));

    expect(screen.queryByTestId('message-correction-composer')).not.toBeInTheDocument();
  });

  // The link has to resolve to something, and an optimistic id resolves to nothing.
  it('hides the affordance on a turn that was never persisted', () => {
    renderMessageContent(unpersisted);

    expect(screen.queryByTestId('message-correct-retry-btn')).not.toBeInTheDocument();
  });

  it('hides the affordance while the turn is still running', () => {
    renderMessageContent(stillRunning);

    expect(screen.queryByTestId('message-correct-retry-btn')).not.toBeInTheDocument();
  });

  it('hides the affordance on a turn that produced no answer to correct', () => {
    renderMessageContent(noAnswer);

    expect(screen.queryByTestId('message-correct-retry-btn')).not.toBeInTheDocument();
  });

  // The load-bearing assertion: a NEW turn carrying correctsQuestId, never an in-place retry.
  // `isRetry` would overwrite the flagged quest and destroy the answer the chain exists to keep.
  it('sends a new turn linked to the corrected quest, not an in-place retry', async () => {
    const onSendMessage = openComposer(messageData);

    fireEvent.change(screen.getByTestId('message-correction-input'), {
      target: { value: 'the figure is Q3, not Q2' },
    });
    fireEvent.click(screen.getByTestId('message-correction-submit-btn'));

    await waitFor(() => expect(onSendMessage).toHaveBeenCalled());
    const [sentMessage, options] = onSendMessage.mock.calls[0];
    expect(sentMessage).toEqual({ prompt: 'the figure is Q3, not Q2' });
    expect(options).toEqual({ correctsQuestId: 'quest-1' });
    expect(options.isRetry).toBeUndefined();
  });

  it('closes the composer once the correction is sent', async () => {
    const onSendMessage = openComposer(messageData, vi.fn().mockResolvedValue(undefined));

    fireEvent.change(screen.getByTestId('message-correction-input'), { target: { value: 'wrong quarter' } });
    fireEvent.click(screen.getByTestId('message-correction-submit-btn'));

    await waitFor(() => expect(screen.queryByTestId('message-correction-composer')).not.toBeInTheDocument());
    expect(onSendMessage).toHaveBeenCalled();
  });

  // A failed send must not eat the user's text - they would have to retype the correction.
  it('keeps the composer and its text open when the send fails', async () => {
    openComposer(messageData, vi.fn().mockRejectedValue(new Error('network')));

    fireEvent.change(screen.getByTestId('message-correction-input'), { target: { value: 'wrong quarter' } });
    fireEvent.click(screen.getByTestId('message-correction-submit-btn'));

    await waitFor(() => expect(screen.getByTestId('message-correction-submit-btn')).not.toBeDisabled());
    expect(screen.getByTestId('message-correction-composer')).toBeInTheDocument();
    expect(screen.getByTestId('message-correction-input')).toHaveValue('wrong quarter');
  });

  it('annotates a turn that was itself sent as a correction', () => {
    renderMessageContent({ ...messageData, correctsQuestId: 'quest-0' } as unknown as IChatHistoryItem);

    expect(screen.getByTestId('message-correction-chip')).toBeInTheDocument();
  });

  it('leaves an ordinary turn unannotated', () => {
    renderMessageContent();

    expect(screen.queryByTestId('message-correction-chip')).not.toBeInTheDocument();
  });
});

describe('MessageContent per-message credits-used chip - enforceCredits gating', () => {
  // Regression coverage: nothing decrements while enforceCredits is off, so the chip
  // must stay hidden even when the user has opted in and the message carries a value.
  const creditsMessageData = { ...messageData, creditsUsed: 42 } as unknown as IChatHistoryItem;

  it('shows the chip when enforcement is on and the user opted in', () => {
    mocks.serverSettings = [{ settingName: 'enforceCredits', settingValue: true }];
    mocks.showCreditsUsed = true;

    renderMessageContent(creditsMessageData);

    expect(screen.getByTestId('credits-used')).toHaveTextContent('42 credits');
    expect(within(screen.getByTestId('credits-used')).getByTestId('credit-icon')).toBeInTheDocument();
  });

  it('shows the chip when the user has never set the preference', () => {
    mocks.serverSettings = [{ settingName: 'enforceCredits', settingValue: true }];
    mocks.showCreditsUsed = undefined;

    renderMessageContent(creditsMessageData);

    expect(screen.getByTestId('credits-used')).toHaveTextContent('42 credits');
  });

  it('hides the chip when the user turned it off in their profile', () => {
    mocks.serverSettings = [{ settingName: 'enforceCredits', settingValue: true }];
    mocks.showCreditsUsed = false;

    renderMessageContent(creditsMessageData);

    expect(screen.queryByTestId('credits-used')).not.toBeInTheDocument();
  });

  it('hides the chip when enforceCredits is off, even with a credits value present', () => {
    mocks.serverSettings = [{ settingName: 'enforceCredits', settingValue: false }];
    mocks.showCreditsUsed = true;

    renderMessageContent(creditsMessageData);

    expect(screen.queryByTestId('credits-used')).not.toBeInTheDocument();
  });

  it('splits an image answer into the chat and image-tool shares', () => {
    mocks.serverSettings = [{ settingName: 'enforceCredits', settingValue: true }];
    mocks.showCreditsUsed = true;

    renderMessageContent({
      ...messageData,
      creditsUsed: 184,
      promptMeta: {
        ...(messageData as IChatHistoryItem).promptMeta,
        tokenUsage: { creditsUsed: 64 },
        functionCalls: [{ name: 'image_generation', creditsUsed: 120 }],
      },
    } as unknown as IChatHistoryItem);

    expect(screen.getByTestId('credits-used')).toHaveTextContent('184 credits (Chat 64 + Image Generation 120)');
  });

  it('hides the chip when the enforceCredits setting is unset (self-host default)', () => {
    mocks.serverSettings = [];
    mocks.showCreditsUsed = true;

    renderMessageContent(creditsMessageData);

    expect(screen.queryByTestId('credits-used')).not.toBeInTheDocument();
  });
});

/**
 * Wiring for the proactive feedback prompt (#1873). AnswerFeedbackPrompt owns its own gating and
 * is covered in its own file; what is only observable from here is that MessageContent actually
 * mounts it, on the right turn, with the props its gating depends on - and mounts it exactly once
 * despite the duplicated desktop/mobile action rows below it.
 */
describe('MessageContent - proactive answer feedback prompt', () => {
  // Verdict 'fail': a recorded tool failure.
  const brokenTurn = {
    ...messageData,
    promptMeta: { functionCalls: [{ name: 'search_knowledge_base', success: false }] },
  } as unknown as IChatHistoryItem;

  it('surfaces the prompt on the newest turn when the pipeline says it broke', () => {
    renderMessageContent(brokenTurn, undefined, { isLastMessage: true });

    expect(screen.getByTestId('answer-feedback-prompt')).toBeInTheDocument();
  });

  it('renders it once, not once per action row', () => {
    renderMessageContent(brokenTurn, undefined, { isLastMessage: true });

    expect(screen.getAllByTestId('answer-feedback-prompt')).toHaveLength(1);
  });

  it('leaves older turns alone - the newest turn is the frequency cap that matters', () => {
    renderMessageContent(brokenTurn, undefined, { isLastMessage: false });

    expect(screen.queryByTestId('answer-feedback-prompt')).not.toBeInTheDocument();
  });

  it('stays silent on a healthy turn', () => {
    renderMessageContent(messageData, undefined, { isLastMessage: true });

    expect(screen.queryByTestId('answer-feedback-prompt')).not.toBeInTheDocument();
  });

  it('stays silent while the turn is still streaming', () => {
    // A turn that has not finished has no final verdict to ask about, and the BugReportModal the
    // prompt targets is not even mounted until the action row renders.
    const streaming = { ...brokenTurn, status: 'running' } as unknown as IChatHistoryItem;

    renderMessageContent(streaming, undefined, { isLastMessage: true });

    expect(screen.queryByTestId('answer-feedback-prompt')).not.toBeInTheDocument();
  });

  it('never nags about a turn the user already reported', () => {
    mocks.sessionFeedback = [{ questId: 'quest-1' }];

    renderMessageContent(brokenTurn, undefined, { isLastMessage: true });

    expect(screen.queryByTestId('answer-feedback-prompt')).not.toBeInTheDocument();
  });

  // Fail-closed: the feedback read has no placeholderData, so `isReported` would otherwise resolve
  // from "unknown" to "false" for one round trip on every fresh load. Without this, an
  // already-reported failing turn would flash the banner it promises never to show.
  it('stays silent on a failing turn while the report-status read is still in flight', () => {
    mocks.sessionFeedbackLoading = true;

    renderMessageContent(brokenTurn, undefined, { isLastMessage: true });

    expect(screen.queryByTestId('answer-feedback-prompt')).not.toBeInTheDocument();
  });

  it('opens the same report modal the persistent Report button opens, anchored to this turn', () => {
    renderMessageContent(brokenTurn, undefined, { isLastMessage: true });
    fireEvent.click(screen.getByTestId('answer-feedback-prompt-report-btn'));

    const modal = screen.getByTestId('bug-report-modal-mock');
    expect(modal).toBeInTheDocument();
    expect(modal).toHaveAttribute('data-quest-id', 'quest-1');
  });
});

describe('MessageContent actions menu - Fork into', () => {
  const main = premiumWorkspaceSurfaces[0];
  const workspace = premiumWorkspaceSurfaces[1];

  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
  });
  afterEach(() => {
    workspaceTargets.value = { current: undefined, copyTargets: [], moveTargets: [] };
  });

  it('keeps the single Fork Notebook item when there is no other workspace', () => {
    workspaceTargets.value = { current: main, copyTargets: [main], moveTargets: [] };

    renderAndOpenActionsMenu();

    expect(screen.getByTestId('message-menu-fork')).toBeInTheDocument();
    expect(screen.queryByTestId('message-menu-fork-into-label')).not.toBeInTheDocument();
  });

  it('lists every usable workspace, current first, when there is another one', () => {
    workspaceTargets.value = { current: main, copyTargets: [main, workspace], moveTargets: [workspace] };

    renderAndOpenActionsMenu();

    expect(screen.getByTestId('message-menu-fork-into-label')).toHaveTextContent('Fork into');
    expect(screen.getByTestId('message-menu-fork-into-main')).toBeInTheDocument();
    expect(screen.getByTestId('message-menu-fork-into-acme')).toBeInTheDocument();
    expect(screen.queryByTestId('message-menu-fork')).not.toBeInTheDocument();
  });

  it('opens the fork at the link its workspace presents to this user', async () => {
    const home = premiumWorkspaceSurfaces.find(surface => surface.id !== null);
    if (!home) throw new Error('expected a registered workspace');
    forkFlow.mutateAsync.mockResolvedValueOnce({ id: 'fork-1', surface: home.id });
    forkFlow.present.mockImplementationOnce(surface => ({
      ...(surface as typeof home),
      sessionHref: (id: string) => `/desk?session=${id}`,
    }));
    workspaceTargets.value = { current: main, copyTargets: [main], moveTargets: [] };

    renderAndOpenActionsMenu();
    fireEvent.click(screen.getByTestId('message-menu-fork'));
    fireEvent.click(screen.getByTestId('fork-confirm-mock'));

    await waitFor(() => expect(forkFlow.navigate).toHaveBeenCalledWith({ href: '/desk?session=fork-1' }));
    expect(forkFlow.present).toHaveBeenCalledWith(home);
  });
});

describe('MessageContent - read-only mode', () => {
  // Persisted (24-hex id) so the correct-and-retry button is eligible when not read-only.
  const persisted = { ...messageData, id: '0123456789abcdef01234567' } as IChatHistoryItem;
  const writeMenuItems = [
    'message-menu-edit',
    'message-menu-pin',
    'message-menu-fork',
    'message-menu-quickstart',
    'message-menu-try-again',
    'message-menu-reprompt',
    'message-send-to-datalake',
    'message-menu-delete',
  ];
  const writeButtons = ['message-report-btn', 'message-correct-retry-btn', 'message-publish-share-btn'];

  beforeEach(() => {
    isFeatureEnabled.mockReset();
    isFeatureEnabled.mockReturnValue(true);
  });

  it('offers every write action when not read-only', () => {
    renderMessageContent(persisted);
    for (const id of writeButtons) expect(screen.getByTestId(id)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
    for (const id of writeMenuItems) expect(screen.getByTestId(id)).toBeInTheDocument();
  });

  it('hides every write action but keeps the read-only ones when read-only', () => {
    renderMessageContent(persisted, undefined, { readOnly: true });
    for (const id of writeButtons) expect(screen.queryByTestId(id)).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
    for (const id of writeMenuItems) expect(screen.queryByTestId(id)).not.toBeInTheDocument();
    expect(screen.getByText('Toggle Code View')).toBeInTheDocument();
    expect(screen.getByText(/^Save as/)).toBeInTheDocument();
  });

  it('shows no proactive report banner on a failing turn when read-only', () => {
    const brokenTurn = {
      ...persisted,
      promptMeta: { functionCalls: [{ name: 'search_knowledge_base', success: false }] },
    } as unknown as IChatHistoryItem;

    renderMessageContent(brokenTurn, undefined, { isLastMessage: true, readOnly: true });

    expect(screen.queryByTestId('answer-feedback-prompt')).not.toBeInTheDocument();
  });
});

describe('MessageContent actions menu - copy turn ID', () => {
  const copyMock = copyTextWithToast as unknown as ReturnType<typeof vi.fn>;

  beforeEach(() => copyMock.mockClear());

  it('copies the persisted quest id with a confirmation toast', () => {
    renderAndOpenActionsMenu();

    fireEvent.click(screen.getByTestId('message-copy-turn-id-btn'));

    expect(copyMock).toHaveBeenCalledWith('quest-1', 'Turn ID copied');
  });

  it('hides the item for an optimistic id, which names no quest', () => {
    renderMessageContent({ ...messageData, id: 'optimistic-quest-1' } as IChatHistoryItem);

    fireEvent.click(screen.getByTestId('message-actions-menu-btn'));

    expect(screen.queryByTestId('message-copy-turn-id-btn')).not.toBeInTheDocument();
  });
});

describe('MessageContent - free model try', () => {
  const owned = { id: 'session-1', userId: 'user-1', users: [], groups: [] };
  const shown = () => screen.queryByTestId('model-trial-action') !== null;
  afterEach(() => {
    mocks.sourceSession = undefined;
  });

  it('sits under the last saved reply of a private notebook the user owns', () => {
    mocks.sourceSession = owned;
    renderMessageContent(messageData, undefined, { isLastMessage: true });
    expect(shown()).toBe(true);
  });

  it.each<[string, Record<string, unknown> | undefined, { isLastMessage?: boolean; readOnly?: boolean }]>([
    ['an earlier reply', owned, { isLastMessage: false }],
    ['a read-only view', owned, { isLastMessage: true, readOnly: true }],
    ['a notebook that has not loaded', undefined, { isLastMessage: true }],
    ["another user's notebook", { ...owned, userId: 'user-2' }, { isLastMessage: true }],
    ['a notebook shared with people', { ...owned, users: [{ userId: 'user-2' }] }, { isLastMessage: true }],
    ['a notebook shared with a group', { ...owned, groups: [{ groupId: 'g' }] }, { isLastMessage: true }],
    ['a public notebook', { ...owned, isGlobalRead: true }, { isLastMessage: true }],
  ])('is not under %s', (_label, session, options) => {
    mocks.sourceSession = session;
    renderMessageContent(messageData, undefined, options);
    expect(shown()).toBe(false);
  });

  it('is not under a reply that is still streaming', () => {
    mocks.sourceSession = owned;
    renderMessageContent({ ...messageData, status: 'running' } as IChatHistoryItem, undefined, { isLastMessage: true });
    expect(shown()).toBe(false);
  });
});

describe('MessageContent - Context item', () => {
  const owned = { id: 'session-1', userId: 'user-1', users: [], groups: [] };
  const offered = () => {
    fireEvent.click(screen.getByTestId('message-actions-menu-btn'));
    return screen.queryByTestId('message-context-breakdown-btn') !== null;
  };
  afterEach(() => {
    mocks.sourceSession = undefined;
  });

  it.each<[string, Record<string, unknown>]>([
    ['a notebook', owned],
    ['a brand-new notebook the server has not saved yet', { ...owned, id: 'optimistic-session-1' }],
  ])('is offered to the owner of %s', (_label, session) => {
    mocks.sourceSession = session;
    renderMessageContent();
    expect(offered()).toBe(true);
  });

  it.each<[string, Record<string, unknown> | undefined, boolean]>([
    ['an editor', { ...owned, userId: 'user-2', users: [{ userId: 'user-1', permissions: ['update'] }] }, false],
    ['a viewer', { ...owned, userId: 'user-2' }, true],
    ['anyone before the notebook has loaded', undefined, false],
  ])('is not offered to %s', (_label, session, readOnly) => {
    mocks.sourceSession = session;
    renderMessageContent(messageData, undefined, { readOnly });
    expect(offered()).toBe(false);
  });
});
