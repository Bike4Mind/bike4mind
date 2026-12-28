// @vitest-environment jsdom
import { chatBackedHostBridge } from '../../__fixtures__/chatBackedHostBridge';
import { act } from 'react';
import { LOCAL_HOST_ID } from '@shared/hostBridge';
import type {
  AttachmentUploadResult,
  ChatAttachment,
  ChatModelOption,
  ChatMessage,
  ChatQueueEvent,
  ChatQueuedMessage,
  ChatToolCall,
} from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPeekDrawer, ReplyBox, useSessionMessages } from './AgentPeekDrawer';
import type { AgentView } from './roster';
import { inheritancePolicy, type WorkerTask } from '@shared/orchestration';
import { assignPersonas } from '@shared/agentPersona';
import { redactForPresenter } from './presenter';
import { agentFixture, createThemedMount, el, query, typeInto } from './testUtils';

let queueListener: ((event: ChatQueueEvent) => void) | null = null;
const queueListeners = new Set<(event: ChatQueueEvent) => void>();
const queueUnsubscribe = vi.fn();
const chat = {
  onStreamEvent: vi.fn(() => () => undefined),
  onQueueChanged: vi.fn((listener: (event: ChatQueueEvent) => void) => {
    queueListeners.add(listener);
    queueListener = event => queueListeners.forEach(notify => notify(event));
    return () => {
      queueListeners.delete(listener);
      queueUnsubscribe();
    };
  }),
  getSession: vi.fn(),
  getQueuedMessages: vi.fn(),
  getHeldRelays: vi.fn(),
  onAttachmentUploadProgress: vi.fn(() => () => undefined),
  pickAttachments: vi.fn<() => Promise<AttachmentUploadResult>>(),
  cancelAttachmentUpload: vi.fn(),
  resolveHeldRelay: vi.fn(),
  regenerateReply: vi.fn(),
  sendMessage: vi.fn(),
  cancelQueuedMessage: vi.fn(),
  sendQueuedMessageNow: vi.fn(),
  respondToApproval: vi.fn(),
  listModels: vi.fn(async (): Promise<{ models: ChatModelOption[] }> => ({ models: [] })),
  taskAction: vi.fn(),
};
const actions = { open: vi.fn(), stop: vi.fn(), archive: vi.fn() };
const onClose = vi.fn();
const themed = createThemedMount();

const renderDrawer = (agent: AgentView) =>
  themed.render(
    <AgentPeekDrawer
      agent={agent}
      persona={assignPersonas([agent]).get(agent.id)}
      onClose={onClose}
      actions={actions}
    />
  );

const sessionWith = (...contents: string[]) => ({
  messages: contents.map((content, index) => ({ id: `m${index}`, role: 'assistant', content })),
});

const awaitingCall = (approvalId: string, command: string): ChatToolCall => ({
  id: `call-${approvalId}`,
  name: 'bash_execute',
  input: { command },
  status: 'awaiting-approval',
  approvalId,
  approvalDetail: command,
});

const sessionWithMessages = (...messages: Array<Partial<ChatMessage>>) => ({
  messages: messages.map((message, index) => ({ id: `m${index}`, role: 'assistant', content: '', ...message })),
});

const input = () => el('orchestrator-peek-reply-input') as HTMLTextAreaElement;
const attachment: ChatAttachment = {
  id: 'attachment-1',
  kind: 'text',
  name: 'notes.txt',
  mediaType: 'text/plain',
  byteSize: 10,
  sourceBytes: 10,
};
const pickFile = () => act(async () => el('orchestrator-peek-attach-btn').click());

const longTask = (): WorkerTask => ({
  version: 1,
  contract: {
    version: 1,
    outcome: 'Verify a bounded scene change with detailed acceptance evidence.',
    rationale: 'Keep lengthy task reports from overwhelming the scene.',
    role: 'implementation',
    paths: ['apps/desktop'],
    contextReferences: [],
    ownedChanges: ['Scene layout'],
    coordinationConstraints: [],
    nonGoals: [],
    acceptanceCriteria: Array.from(
      { length: 8 },
      (_, index) =>
        `Criterion ${index}: preserve scene geometry, keyboard navigation, task actions and readable evidence.`
    ),
    verification: ['Focused tests'],
    assumptions: [],
    escalationConditions: [],
  },
  automaticUpgrades: 0,
  resolvedDecisions: [],
  attempts: Array.from({ length: 3 }, (_, index) => ({
    id: `attempt-${index}`,
    model: 'worker',
    startedAt: '2026-10-01T00:00:00.000Z',
    trigger: 'initial' as const,
  })),
  state: {
    status: 'completed',
    accepted: false,
    changedPaths: ['apps/desktop/scene.tsx'],
    verification: Array.from({ length: 8 }, (_, index) => ({
      criterion: `Criterion ${index}`,
      command: 'pnpm test',
      outcome: 'passed' as const,
      evidence: 'Measured artwork bounds before and after selection and checked every action in a narrow pane.',
    })),
    unmetCriteria: [],
    handoff: 'Detailed handoff with all verification results and observations.',
  },
});

async function typeAndSend(text: string) {
  await typeInto(input(), text);
  await act(async () => el('orchestrator-peek-send-btn').click());
}

const pressEnter = (init: KeyboardEventInit = {}) =>
  act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }));
  });

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  queueListener = null;
  queueListeners.clear();
  chat.getSession.mockResolvedValue(sessionWith('message 1', 'message 2', 'message 3', 'message 4'));
  chat.getQueuedMessages.mockResolvedValue([]);
  chat.sendMessage.mockResolvedValue({ ok: true, messageId: 'x' });
  chat.cancelQueuedMessage.mockResolvedValue(undefined);
  chat.sendQueuedMessageNow.mockResolvedValue(undefined);
  chat.respondToApproval.mockResolvedValue(undefined);
  chat.listModels.mockResolvedValue({ models: [] });
  chat.getHeldRelays.mockResolvedValue([]);
  chat.pickAttachments.mockReset().mockResolvedValue({ attachments: [attachment], rejected: [], failed: [] });
  chat.cancelAttachmentUpload.mockResolvedValue(undefined);
  chat.resolveHeldRelay.mockResolvedValue(undefined);
  (window as unknown as { b4m: unknown }).b4m = { host: chatBackedHostBridge(), chat };
});

afterEach(() => {
  themed.unmount();
  vi.restoreAllMocks();
});

describe('AgentPeekDrawer', () => {
  it('acknowledges visible refreshed replies but not hidden content', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    function Messages({ refreshKey, visible }: { refreshKey: string; visible: boolean }) {
      useSessionMessages('a1', refreshKey, visible);
      return null;
    }
    await themed.render(<Messages refreshKey="first" visible />);
    const acknowledgements = () => chat.getSession.mock.calls.filter(([, viewed]) => viewed === true);
    expect(acknowledgements().length).toBeGreaterThan(0);
    const opened = acknowledgements().length;
    await themed.render(<Messages refreshKey="next" visible />);
    vi.useFakeTimers();
    try {
      await act(async () => {
        queueListener?.({ sessionId: 'a1', queued: [] });
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(acknowledgements().length).toBeGreaterThan(opened);
      expect(chat.getSession).toHaveBeenCalledWith('a1', true);
    } finally {
      vi.useRealTimers();
    }
    await themed.render(<Messages refreshKey="next" visible={false} />);
    const hidden = acknowledgements().length;
    await themed.render(<Messages refreshKey="hidden-update" visible={false} />);
    expect(acknowledgements()).toHaveLength(hidden);
    await themed.render(<Messages refreshKey="next" visible />);
    expect(acknowledgements().length).toBeGreaterThan(hidden);
  });

  it('shows the title and the full conversation, with reply and actions outside its scroll, as a named region', async () => {
    await renderDrawer(agentFixture('a1', 'working', { title: 'Fix the flaky login test' }));
    expect(query('orchestrator-peek-persona'), 'no redundant persona subtitle').toBeNull();
    expect(document.body.textContent).toContain('Fix the flaky login test');

    const context = el('orchestrator-peek-conversation');
    // The full conversation, not only the last three messages.
    for (const message of ['message 1', 'message 2', 'message 4']) expect(context.textContent).toContain(message);
    expect(query('orchestrator-peek-context-toggle')).toBeNull();
    for (const action of ['reply-input', 'send-btn', 'open-btn', 'actions-menu-btn', 'header']) {
      expect(context.contains(el(`orchestrator-peek-${action}`)), action).toBe(false);
    }
    const style = getComputedStyle(el('orchestrator-peek-drawer'));
    expect(style.maxWidth).toBe('100%');
    expect(style.maxHeight).toBe('100%');
    expect(style.overflowY).toBe('hidden');
    expect(getComputedStyle(el('chat-thread')).overflowY).toBe('auto');

    const drawer = el('orchestrator-peek-drawer');
    expect(drawer.getAttribute('role')).toBe('region');
    expect(drawer.getAttribute('aria-label')).toMatch(/^Agent details: /);
    expect(query('orchestrator-peek-close-btn'), 'closed by Escape or a click outside, not a button').toBeNull();
  });

  it('shows the model display name beside the state chip, falling back to the raw id', async () => {
    chat.listModels.mockResolvedValue({ models: [{ id: 'gpt-5.2', name: 'GPT-5.2' } as ChatModelOption] });
    await renderDrawer(agentFixture('a1', 'working', { model: 'gpt-5.2' }));
    expect(el('orchestrator-peek-model').textContent).toBe('GPT-5.2');
    expect(el('orchestrator-peek-model').getAttribute('title')).toBe('GPT-5.2');
    expect(el('orchestrator-peek-status-row').contains(el('orchestrator-peek-model'))).toBe(true);

    await renderDrawer(agentFixture('a2', 'working', { model: 'unlisted-model' }));
    expect(el('orchestrator-peek-model').textContent).toBe('unlisted-model');
  });

  it('omits the model line when the agent has no model', async () => {
    await renderDrawer(agentFixture('a1', 'working', { model: '' }));
    expect(query('orchestrator-peek-model')).toBeNull();
  });

  it('still shows the model for a presenter-redacted agent', async () => {
    const real = agentFixture('a1', 'working', { model: 'gpt-5.2', title: 'Secret customer task' });
    const [redacted] = redactForPresenter({ agents: [real], parent: {}, approvals: [] }, new Map([['a1', 1]])).agents;
    await renderDrawer(redacted);
    expect(el('orchestrator-peek-model').textContent).toBe('gpt-5.2');
    expect(document.body.textContent).not.toContain('Secret customer task');
  });

  it('gives the title its own row, with the full title on hover, and the status chips beneath it', async () => {
    const title = 'Status of the very long agent task title that cannot fit beside its chips';
    await renderDrawer(agentFixture('a1', 'working', { title }));
    const header = el('orchestrator-peek-header');
    const titleEl = el('orchestrator-peek-title');
    // The title row: the title, then the stage's More menu when it lends one.
    expect(header.firstElementChild?.firstElementChild).toBe(titleEl);
    expect(titleEl.textContent).toBe(title);
    expect(titleEl.getAttribute('title')).toBe(title);
    const statusRow = el('orchestrator-peek-status-row');
    expect(header.lastElementChild).toBe(statusRow);
    expect(statusRow.contains(titleEl)).toBe(false);
    expect(statusRow.textContent).not.toBe('');
  });

  it('folds the injected task preamble and clamps a long prompt behind Show more', async () => {
    const preamble = '[You are running in a git worktree made for this task: /wt/x, on a new\nbranch b cut from main.]';
    const task = Array.from({ length: 12 }, (_, index) => `Line ${index} of the task`).join('\n');
    chat.getSession.mockResolvedValue(
      sessionWithMessages({ role: 'user', content: `${preamble}\n\n${task}` }, { content: 'on it' })
    );
    await renderDrawer(agentFixture('a1'));
    expect(el('chat-message-user-text').textContent).toBe(task);
    expect(query('chat-message-user-preamble')).toBeNull();
    await act(async () => el('chat-message-user-preamble-toggle').click());
    expect(el('chat-message-user-preamble').textContent).toBe(preamble);

    const more = el('chat-message-user-more-btn');
    expect(more.textContent).toBe('Show more');
    expect(getComputedStyle(el('chat-message-user-text')).overflow).toBe('hidden');
    await act(async () => more.click());
    expect(el('chat-message-user-more-btn').textContent).toBe('Show less');
    expect(getComputedStyle(el('chat-message-user-text')).overflow).not.toBe('hidden');
  });

  it('leaves a short prompt whole, with no toggles', async () => {
    chat.getSession.mockResolvedValue(sessionWithMessages({ role: 'user', content: 'go' }));
    await renderDrawer(agentFixture('a1'));
    expect(el('chat-message-user-text').textContent).toBe('go');
    expect(query('chat-message-user-more-btn')).toBeNull();
    expect(query('chat-message-user-preamble-toggle')).toBeNull();
  });

  it('opens on the newest message and follows new ones, until the reader scrolls up', async () => {
    let height = 900;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    await renderDrawer(agentFixture('a1'));
    const thread = el('chat-thread');
    expect(thread.scrollTop).toBe(900);

    height = 1200;
    chat.getSession.mockResolvedValue(sessionWith('message 1', 'message 2', 'message 3', 'message 4', 'message 5'));
    await renderDrawer(agentFixture('a1', 'working', { updatedAt: '2026-10-02T00:00:00.000Z' }));
    expect(thread.scrollTop).toBe(1200);

    thread.scrollTop = 100;
    await act(async () => thread.dispatchEvent(new Event('scroll')));
    height = 1500;
    chat.getSession.mockResolvedValue(sessionWith('message 1', 'message 2', 'message 3', 'message 4', 'm5', 'm6'));
    await renderDrawer(agentFixture('a1', 'working', { updatedAt: '2026-10-03T00:00:00.000Z' }));
    expect(thread.scrollTop, 'a reader who scrolled up stays put').toBe(100);
  });

  it('refetches when the agent updatedAt changes, ignoring a fetch that resolves after the newer one', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    chat.getSession.mockReturnValueOnce(new Promise(resolve => (resolveFirst = resolve)));
    await renderDrawer(agentFixture('a1'));
    chat.getSession.mockResolvedValue(sessionWith('current'));
    await renderDrawer(agentFixture('a1', 'working', { updatedAt: '2026-10-02T00:00:00.000Z' }));
    expect(chat.getSession).toHaveBeenCalledTimes(2);
    await act(async () => resolveFirst(sessionWith('outdated')));
    const text = document.body.textContent ?? '';
    expect(text).toContain('current');
    expect(text).not.toContain('outdated');
  });

  it('shows an inline error when the session cannot be read', async () => {
    chat.getSession.mockRejectedValue(new Error('disk gone'));
    await renderDrawer(agentFixture('a1'));
    expect(el('orchestrator-peek-load-error').textContent).toBe('disk gone');
  });

  it('shows a held relay and resolves it for the agent, not the open conversation', async () => {
    chat.getHeldRelays.mockResolvedValue([
      {
        id: 'h1',
        sessionId: 'a1',
        text: 'please merge',
        heldAt: '2026-10-01T00:00:00.000Z',
        reason: 'other-project',
        relay: { fromSessionId: 'x', fromTitle: 'Sender', hops: 1 },
      },
    ]);
    await renderDrawer(agentFixture('a1', 'needs-you'));
    expect(el('orchestrator-peek-held-relays').textContent).toContain('please merge');
    await act(async () => el('held-relay-deliver-btn').click());
    expect(chat.resolveHeldRelay).toHaveBeenCalledWith('a1', 'h1', true);
  });

  it('retries a failed turn, and says nothing when another surface already started it', async () => {
    chat.getSession.mockResolvedValue({
      messages: [
        { id: 'p', role: 'user', content: 'go', createdAt: '2026-10-01T00:00:00.000Z' },
        { id: 'r', role: 'assistant', content: '', error: 'Network down', createdAt: '2026-10-01T00:00:00.000Z' },
      ],
    });
    chat.regenerateReply.mockResolvedValue({ ok: false, error: 'This conversation is still replying.', busy: true });
    await renderDrawer(agentFixture('a1', 'failed'));
    await act(async () => el('chat-message-assistant-regenerate-btn').click());
    expect(chat.regenerateReply).toHaveBeenCalledWith('a1');
    expect(query('orchestrator-peek-load-error')).toBeNull();

    chat.regenerateReply.mockResolvedValue({ ok: false, error: 'Sign in to regenerate this reply.' });
    await act(async () => el('chat-message-assistant-regenerate-btn').click());
    expect(el('orchestrator-peek-load-error').textContent).toBe('Sign in to regenerate this reply.');
  });

  it('offers no Regenerate on a finished worker, which would set its task running again', async () => {
    chat.getSession.mockResolvedValue({
      messages: [
        { id: 'p', role: 'user', content: 'go', createdAt: '2026-10-01T00:00:00.000Z' },
        { id: 'r', role: 'assistant', content: 'done', createdAt: '2026-10-01T00:00:00.000Z' },
      ],
    });
    await renderDrawer(agentFixture('a1', 'done'));
    expect(query('chat-message-assistant')).not.toBeNull();
    expect(query('chat-message-assistant-regenerate-btn')).toBeNull();
  });

  it('sends the reply to the agent session on Enter, but not on Shift+Enter or while composing', async () => {
    await renderDrawer(agentFixture('a1'));
    await typeInto(input(), 'hello');
    await pressEnter({ shiftKey: true });
    await pressEnter({ isComposing: true });
    expect(chat.sendMessage).not.toHaveBeenCalled();
    await pressEnter();
    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
    expect(chat.sendMessage).toHaveBeenCalledWith({ sessionId: 'a1', text: 'hello', typedText: 'hello' });
    expect(query('thread-queued-list')).toBeNull();
    expect(input().value).toBe('');
  });

  it('leaves Escape alone in the peek drawer reply box', async () => {
    await renderDrawer(agentFixture('a1'));
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    await act(async () => {
      input().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
  });

  it('stops a running turn on Escape only when the reply box opts in', async () => {
    const stop = vi.fn();
    const renderBox = (streaming: boolean) =>
      themed.render(
        <ReplyBox
          agentId="a1"
          hostId={LOCAL_HOST_ID}
          canAttach={false}
          actionButton={null}
          onSent={() => undefined}
          stopTurn={{ streaming, stop }}
        />
      );
    const pressEscape = (init: KeyboardEventInit = {}) =>
      act(async () => {
        input().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
        );
      });
    await renderBox(false);
    await pressEscape();
    expect(stop).not.toHaveBeenCalled();
    themed.unmount();
    await renderBox(true);
    await pressEscape({ isComposing: true });
    expect(stop, 'Escape that cancels an IME candidate').not.toHaveBeenCalled();
    await pressEscape();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('shows the turn line while the agent works, and drops it when the turn ends', async () => {
    const reply = { role: 'assistant' as const, content: '' };
    chat.getSession.mockResolvedValue({
      ...sessionWithMessages({ role: 'user', content: 'go' }, reply),
      replyInFlight: { messageId: 'm1', startedAt: Date.now() },
    });
    await renderDrawer(agentFixture('a1', 'working'));
    expect(el('chat-thread').contains(el('chat-turn-status'))).toBe(true);
    expect(el('chat-turn-status-text').textContent).toContain('Thinking...');
    chat.getSession.mockResolvedValue(
      sessionWithMessages({ role: 'user', content: 'go' }, { ...reply, content: 'done' })
    );
    await renderDrawer(agentFixture('a1', 'done'));
    expect(query('chat-turn-status')).toBeNull();
  });

  it('does not carry a running turn over to the next agent when its session cannot be read', async () => {
    chat.getSession.mockResolvedValue({
      ...sessionWithMessages({ role: 'user', content: 'go' }, { content: '' }),
      replyInFlight: { messageId: 'm1', startedAt: Date.now() },
    });
    await renderDrawer(agentFixture('a1', 'working'));
    expect(query('chat-turn-status')).not.toBeNull();
    chat.getSession.mockRejectedValue(new Error('disk gone'));
    await renderDrawer(agentFixture('a2', 'done'));
    expect(query('chat-turn-status')).toBeNull();
    expect(el('orchestrator-peek-send-btn').dataset.composerAction).toBe('send');
  });

  it('stops a working agent from the empty reply box button only, never from Enter or Escape', async () => {
    await renderDrawer(agentFixture('a1', 'working'));
    const button = el('orchestrator-peek-send-btn') as HTMLButtonElement;
    expect(button.dataset.composerAction).toBe('stop');
    expect(button.getAttribute('aria-label')).toBe('Stop generating');
    await pressEnter();
    await act(async () => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(actions.stop).not.toHaveBeenCalled();
    await act(async () => button.click());
    expect(actions.stop).toHaveBeenCalledExactlyOnceWith('a1');

    await renderDrawer(agentFixture('a1', 'done'));
    expect(button.dataset.composerAction).toBe('send');
    expect(button.disabled).toBe(true);
  });

  it('does not stop the agent on the second click of a double-click on Queue', async () => {
    await renderDrawer(agentFixture('a1', 'working'));
    await typeAndSend('hello');
    const button = el('orchestrator-peek-send-btn');
    expect(button.dataset.composerAction).toBe('stop');
    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
    });
    expect(actions.stop).not.toHaveBeenCalled();
  });

  it('offers Queue, not Stop, while a file uploads and once it is attached', async () => {
    let finishUpload!: (result: AttachmentUploadResult) => void;
    chat.pickAttachments.mockReturnValueOnce(new Promise(resolve => (finishUpload = resolve)));
    await renderDrawer(agentFixture('a1', 'working'));
    await pickFile();
    const button = el('orchestrator-peek-send-btn') as HTMLButtonElement;
    expect(button.dataset.composerAction).toBe('queue');
    expect(button.disabled).toBe(true);
    await act(async () => finishUpload({ attachments: [attachment], rejected: [], failed: [] }));
    expect(button.dataset.composerAction).toBe('queue');
    expect(button.disabled).toBe(false);
  });

  it('sends once when Enter is pressed twice before the first send settles', async () => {
    let finish: (value: unknown) => void = () => {};
    chat.sendMessage.mockReturnValue(new Promise(resolve => (finish = resolve)));
    await renderDrawer(agentFixture('a1'));
    await typeInto(input(), 'hello');
    await pressEnter();
    await pressEnter();
    expect((el('orchestrator-peek-send-btn') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish({ ok: true, messageId: 'x' }));
    expect(chat.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('uploads a file to the selected agent and sends it without text', async () => {
    let finishUpload!: (result: AttachmentUploadResult) => void;
    chat.pickAttachments.mockReturnValueOnce(new Promise(resolve => (finishUpload = resolve)));
    await renderDrawer(agentFixture('worker-1'));
    await pickFile();
    expect(chat.pickAttachments).toHaveBeenCalledWith(LOCAL_HOST_ID, 'worker-1', expect.any(String));
    expect((el('orchestrator-peek-send-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((el('orchestrator-peek-attach-btn') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => finishUpload({ attachments: [attachment], rejected: [], failed: [] }));
    expect(el('attachment-row').textContent).toContain('notes.txt');
    await pressEnter();
    expect(chat.sendMessage).toHaveBeenCalledWith({
      sessionId: 'worker-1',
      text: '',
      typedText: '',
      attachments: [attachment],
    });
    expect(query('attachment-row')).toBeNull();
  });

  it('keeps a refused attachment available for retry and scopes it to the selected agent', async () => {
    chat.sendMessage.mockResolvedValueOnce({ ok: false, error: 'Could not send the attachment' });
    await renderDrawer(agentFixture('worker-1'));
    await pickFile();
    await typeAndSend('Look at these notes');
    expect(el('orchestrator-peek-error').textContent).toBe('Could not send the attachment');
    expect(el('attachment-row').textContent).toContain('notes.txt');
    expect(input().value).toBe('Look at these notes');

    await renderDrawer(agentFixture('worker-2'));
    expect(query('attachment-row')).toBeNull();
    await typeAndSend('hello');
    expect(chat.sendMessage).toHaveBeenLastCalledWith({ sessionId: 'worker-2', text: 'hello', typedText: 'hello' });
  });

  it('shows the queued reply in history and keeps its queue actions', async () => {
    chat.sendMessage.mockResolvedValue({
      ok: true,
      queued: true,
      message: { id: 'q1', sessionId: 'a1', text: 'hello' },
    });
    await renderDrawer(agentFixture('a1'));
    await typeAndSend('hello');
    const queuedReply = el('thread-queued-message');
    expect(el('chat-thread').contains(queuedReply)).toBe(true);
    expect(queuedReply.textContent).toContain('Queued');
    expect(queuedReply.textContent).toContain('hello');
    await act(async () => el('thread-queued-send-now-btn').click());
    expect(chat.sendQueuedMessageNow).toHaveBeenCalledWith('a1', 'q1');
    expect(query('thread-queued-list')).toBeNull();

    await typeAndSend('again');
    await act(async () => el('thread-queued-cancel-btn').click());
    expect(chat.cancelQueuedMessage).toHaveBeenCalledWith('a1', 'q1');
    expect(query('thread-queued-list')).toBeNull();

    chat.cancelQueuedMessage.mockRejectedValueOnce(new Error('too late'));
    await typeAndSend('third');
    await act(async () => el('thread-queued-cancel-btn').click());
    expect(el('orchestrator-peek-error').textContent, 'a failed action keeps the queued reply and says why').toBe(
      'too late'
    );
    expect(query('thread-queued-list')).not.toBeNull();
  });

  it('clears the queued reply once the message leaves that session queue', async () => {
    const message = { id: 'q1', sessionId: 'a1', text: 'hello' } as ChatQueuedMessage;
    chat.sendMessage.mockResolvedValue({ ok: true, queued: true, message });
    await renderDrawer(agentFixture('a1'));
    await typeAndSend('hello');
    expect(chat.onQueueChanged).toHaveBeenCalled();

    const emit = (event: ChatQueueEvent) => act(async () => queueListener?.(event));
    await emit({ sessionId: 'other', queued: [] });
    await emit({ sessionId: 'a1', queued: [message] });
    expect(query('thread-queued-list')).not.toBeNull();

    await emit({ sessionId: 'a1', queued: [] });
    expect(query('thread-queued-list')).toBeNull();

    themed.unmount();
    expect(queueUnsubscribe.mock.calls.length, 'every queue subscription ends on unmount').toBe(
      chat.onQueueChanged.mock.calls.length
    );
  });

  it('loads an existing queued reply when the scene conversation opens', async () => {
    chat.getQueuedMessages.mockResolvedValueOnce([
      { id: 'q1', sessionId: 'a1', text: 'already waiting', queuedAt: '2026-10-01T00:00:00.000Z' },
    ]);
    await renderDrawer(agentFixture('a1'));
    expect(chat.getQueuedMessages).toHaveBeenCalledWith('a1');
    expect(el('thread-queued-message').textContent).toContain('already waiting');
  });

  it('never shows the queued reply when the queue drains before the send resolves', async () => {
    const message = { id: 'q1', sessionId: 'a1', text: 'hello' } as ChatQueuedMessage;
    // Main announces the enqueue, the reply ends and flushes it, and only then does the invoke resolve.
    chat.sendMessage.mockImplementation(async () => {
      queueListener?.({ sessionId: 'a1', queued: [message] });
      queueListener?.({ sessionId: 'a1', queued: [] });
      return { ok: true, queued: true, message };
    });
    await renderDrawer(agentFixture('a1'));
    await typeAndSend('hello');
    expect(query('thread-queued-list')).toBeNull();
  });

  it.each([false, true])('restores a returned queued attachment (early return: %s)', async early => {
    const message = { id: 'q1', sessionId: 'a1', text: 'hello', attachments: [attachment] } as ChatQueuedMessage;
    const returned = {
      sessionId: 'a1',
      queued: [],
      returned: { messages: [message], reason: 'refused', detail: 'This model could not read the file.' },
    } satisfies ChatQueueEvent;
    chat.sendMessage.mockImplementationOnce(async () => {
      if (early) queueListener?.(returned);
      return { ok: true, queued: true, message };
    });
    await renderDrawer(agentFixture('a1'));
    await pickFile();
    await typeAndSend('hello');
    if (!early) {
      expect(query('attachment-row')).toBeNull();
      await act(async () => queueListener?.(returned));
    }
    expect(query('thread-queued-list')).toBeNull();
    expect(el('orchestrator-peek-error').textContent).toBe(returned.returned.detail);
    expect(el('attachment-row').textContent).toContain('notes.txt');
    expect(input().value).toBe('hello');
  });

  it('puts a returned text-only queued message back in the box', async () => {
    const message = { id: 'q1', sessionId: 'a1', text: 'use the second clip' } as ChatQueuedMessage;
    chat.sendMessage.mockResolvedValueOnce({ ok: true, queued: true, message });
    await renderDrawer(agentFixture('a1'));
    await typeAndSend('use the second clip');
    expect(input().value).toBe('');
    await act(async () =>
      queueListener?.({ sessionId: 'a1', queued: [], returned: { messages: [message], reason: 'stopped' } })
    );
    expect(query('thread-queued-list')).toBeNull();
    expect(input().value).toBe('use the second clip');
  });

  it('puts back a message queued before the box mounted when Stop hands it back', async () => {
    const message = { id: 'q1', sessionId: 'a1', text: 'use the second clip' } as ChatQueuedMessage;
    chat.getQueuedMessages.mockResolvedValue([message]);
    await themed.render(
      <ReplyBox
        agentId="a1"
        hostId={LOCAL_HOST_ID}
        canAttach={false}
        actionButton={null}
        onSent={() => undefined}
        stopTurn={{ streaming: true, stop: () => undefined }}
      />
    );
    await act(async () =>
      queueListener?.({ sessionId: 'a1', queued: [], returned: { messages: [message], reason: 'stopped' } })
    );
    expect(input().value).toBe('use the second clip');
  });

  it.each([false, true])(
    'puts back every draft the Stop return hands back (before the first queue read: %s)',
    async beforeRead => {
      const first = { id: 'q1', sessionId: 'a1', text: 'first' } as ChatQueuedMessage;
      const second = { id: 'q2', sessionId: 'a1', text: 'second' } as ChatQueuedMessage;
      let finishRead: (messages: ChatQueuedMessage[]) => void = () => {};
      chat.getQueuedMessages.mockReturnValue(new Promise(resolve => (finishRead = resolve)));
      await themed.render(
        <ReplyBox
          agentId="a1"
          hostId={LOCAL_HOST_ID}
          canAttach={false}
          actionButton={null}
          onSent={() => undefined}
          stopTurn={{ streaming: true, stop: () => undefined }}
        />
      );
      if (!beforeRead) await act(async () => finishRead([first, second]));
      await act(async () =>
        queueListener?.({ sessionId: 'a1', queued: [], returned: { messages: [first, second], reason: 'stopped' } })
      );
      if (beforeRead) await act(async () => finishRead([]));
      expect(input().value).toBe('first\n\nsecond');
    }
  );

  it('puts back every draft a Stop return handed back while Send was pending, once and in order', async () => {
    const first = { id: 'q1', sessionId: 'a1', text: 'first' } as ChatQueuedMessage;
    const second = { id: 'q2', sessionId: 'a1', text: 'second' } as ChatQueuedMessage;
    let finishSend: (value: unknown) => void = () => {};
    chat.sendMessage.mockReturnValue(new Promise(resolve => (finishSend = resolve)));
    await themed.render(
      <ReplyBox
        agentId="a1"
        hostId={LOCAL_HOST_ID}
        canAttach={false}
        actionButton={null}
        onSent={() => undefined}
        stopTurn={{ streaming: true, stop: () => undefined }}
      />
    );
    await typeInto(input(), 'hello');
    await pressEnter();
    await act(async () =>
      queueListener?.({ sessionId: 'a1', queued: [], returned: { messages: [first, second], reason: 'stopped' } })
    );
    await act(async () => finishSend({ ok: true, messageId: 'x' }));
    expect(input().value).toBe('first\n\nsecond');
  });

  it('shows the error when the send is refused or throws', async () => {
    chat.sendMessage.mockResolvedValueOnce({ ok: false, error: 'Signed out' });
    await renderDrawer(agentFixture('a1'));
    await typeAndSend('hello');
    expect(el('orchestrator-peek-error').textContent).toBe('Signed out');
    chat.sendMessage.mockRejectedValueOnce(new Error('ipc down'));
    await act(async () => el('orchestrator-peek-send-btn').click());
    expect(el('orchestrator-peek-error').textContent).toBe('ipc down');
  });

  it('hides Stop for a finished agent', async () => {
    await renderDrawer(agentFixture('a1', 'done'));
    await act(async () => el('orchestrator-peek-actions-menu-btn').click());
    expect(query('orchestrator-peek-stop-btn')).toBeNull();
  });

  it('aligns the split action left and Send right in one row, keeping Open primary; Stop and Archive act', async () => {
    await renderDrawer(agentFixture('a1'));
    const row = el('orchestrator-peek-action-row');
    expect(row.firstElementChild).toBe(el('orchestrator-peek-actions'));
    expect(row.lastElementChild?.contains(el('orchestrator-peek-send-btn'))).toBe(true);
    const rowStyle = getComputedStyle(row);
    expect(rowStyle.display).toBe('flex');
    expect(rowStyle.justifyContent).toBe('space-between');
    expect(query('orchestrator-peek-archive-btn')).toBeNull();
    await act(async () => el('orchestrator-peek-open-btn').click());
    expect(actions.open).toHaveBeenCalledWith('a1');
    await act(async () => el('orchestrator-peek-actions-menu-btn').click());
    expect(el('orchestrator-peek-actions-menu-btn').getAttribute('aria-expanded')).toBe('true');
    expect(el('orchestrator-peek-stop-btn').textContent).toBe('Stop');
    expect(el('orchestrator-peek-archive-btn').textContent).toBe('Archive');
    await act(async () => el('orchestrator-peek-stop-btn').click());
    expect(actions.stop).toHaveBeenCalledWith('a1');
    await act(async () => el('orchestrator-peek-actions-menu-btn').click());
    await act(async () => el('orchestrator-peek-archive-btn').click());
    expect(actions.archive).toHaveBeenCalledWith('a1');
    expect(onClose).toHaveBeenCalled();
  });

  describe('pending requests', () => {
    const pendingSession = () =>
      sessionWithMessages({ content: 'Checking the tree' }, { toolCalls: [awaitingCall('ap-1', 'rm -rf build')] });

    it('shows the pending approval of a non-active session and answers it through the thread IPC', async () => {
      chat.getSession.mockResolvedValue(pendingSession());
      await renderDrawer(agentFixture('child-1', 'needs-you', { workerTask: longTask() }));
      expect(chat.getSession).toHaveBeenCalledWith('child-1');
      expect(query('agent-task-details'), 'no task-management sections around the approval').toBeNull();
      expect(query('agent-task-state')).toBeNull();
      const pending = el('orchestrator-peek-conversation');
      expect(pending.querySelector('[data-testid="chat-tool-approval"]')).not.toBeNull();
      expect(pending.textContent).toContain('rm -rf build');
      chat.getSession.mockResolvedValue(
        sessionWithMessages({
          toolCalls: [{ ...awaitingCall('ap-1', 'rm -rf build'), status: 'done', approvalId: undefined }],
        })
      );
      await act(async () => el('chat-tool-approve-always').click());
      expect(chat.respondToApproval).toHaveBeenCalledWith('ap-1', { decision: 'always' });
      expect(chat.taskAction).not.toHaveBeenCalled();
      expect(query('chat-tool-approval')).toBeNull();
    });

    it('drops the card once the agent no longer needs the user', async () => {
      chat.getSession.mockResolvedValue(pendingSession());
      await renderDrawer(agentFixture('child-1', 'needs-you'));
      expect(query('chat-tool-approval')).not.toBeNull();
      chat.getSession.mockResolvedValue(
        sessionWithMessages({
          toolCalls: [{ ...awaitingCall('ap-1', 'ls'), status: 'running', approvalId: undefined }],
        })
      );
      await renderDrawer(agentFixture('child-1', 'working'));
      expect(chat.getSession).toHaveBeenCalledTimes(2);
      expect(query('chat-tool-approval')).toBeNull();
    });

    it('refetches while waiting so a second request shows up', async () => {
      chat.getSession.mockResolvedValue(pendingSession());
      const waiting = agentFixture('child-1', 'needs-you', {
        activity: { kind: 'tool', tool: 'bash_execute', detail: 'rm -rf build' },
      });
      await renderDrawer(waiting);
      chat.getSession.mockResolvedValue(sessionWithMessages({ toolCalls: [awaitingCall('ap-2', 'git push')] }));
      await renderDrawer({ ...waiting, activity: { kind: 'tool', tool: 'bash_execute', detail: 'git push' } });
      expect(el('orchestrator-peek-conversation').textContent).toContain('git push');
    });

    it('puts the card back with the error when the answer cannot be delivered', async () => {
      chat.getSession.mockResolvedValue(pendingSession());
      chat.respondToApproval.mockRejectedValue(new Error('gate gone'));
      await renderDrawer(agentFixture('child-1', 'needs-you'));
      await act(async () => el('chat-tool-approve-always').click());
      expect(el('orchestrator-peek-load-error').textContent).toBe('gate gone');
      expect(query('chat-tool-approval')).not.toBeNull();
    });

    it('answers an ask-the-user question with the thread question card', async () => {
      chat.getSession.mockResolvedValue(
        sessionWithMessages({
          toolCalls: [
            {
              id: 'q-call',
              name: 'ask_user',
              input: {
                questions: [
                  {
                    question: 'Which branch?',
                    options: [
                      { label: 'main', description: 'The default branch' },
                      { label: 'dev', description: 'The integration branch' },
                    ],
                  },
                ],
              },
              status: 'awaiting-approval',
              approvalId: 'ap-q',
            },
          ],
        })
      );
      await renderDrawer(agentFixture('child-1', 'needs-you'));
      expect(el('orchestrator-peek-conversation').textContent).toContain('Which branch?');
      await act(async () => el('chat-question-skip').click());
      expect(chat.respondToApproval).toHaveBeenCalledWith('ap-q', { decision: 'deny' });
    });
  });

  it('renders user, assistant and tool-call-only turns through the shared thread', async () => {
    chat.getSession.mockResolvedValue(
      sessionWithMessages(
        { role: 'user', content: 'go' },
        { content: '' },
        { content: '', toolCalls: [{ id: 'c1', name: 'bash_execute', input: { command: 'ls' }, status: 'done' }] },
        { content: 'on it' }
      )
    );
    await renderDrawer(agentFixture('a1'));
    expect(el('chat-message-user-text').textContent).toBe('go');
    expect(el('orchestrator-peek-conversation').textContent).toContain('ls');
    expect(document.body.textContent).toContain('on it');
    expect(query('orchestrator-peek-message'), 'no drawer-private renderer').toBeNull();
  });

  it('moves focus into the drawer on open and back to the opener on close', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    await renderDrawer(agentFixture('a1'));
    expect(document.activeElement).toBe(el('orchestrator-peek-drawer'));
    themed.unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it('does not restore focus to an opener that left the document', async () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    await renderDrawer(agentFixture('a1'));
    opener.remove();
    expect(() => themed.unmount()).not.toThrow();
    expect(document.activeElement).not.toBe(opener);
  });
});

describe('structured task actions in the conversation drawer', () => {
  const openTaskControls = () => act(async () => el('orchestrator-peek-task-toggle').click());
  const taskNote = () => el('agent-task-note').querySelector('textarea') as HTMLTextAreaElement;

  it('keeps completed tasks reviewable after viewing and preserves the assessment while collapsed', async () => {
    const workerTask = longTask();
    if (workerTask.state.status !== 'completed') throw new Error('Expected a completed task fixture');
    chat.taskAction.mockResolvedValue({
      id: 'a1',
      workerTask: { ...workerTask, state: { ...workerTask.state, accepted: true, assessment: 'Reviewed evidence' } },
    });
    await renderDrawer(agentFixture('a1', 'done', { workerTask }));
    expect(query('agent-task-panel')).toBeNull();
    expect(el('orchestrator-peek-status-row').contains(el('orchestrator-peek-task-toggle'))).toBe(true);
    expect(el('orchestrator-peek-task-controls').hidden).toBe(true);
    expect(el('orchestrator-peek-task-toggle').getAttribute('aria-expanded')).toBe('false');
    await openTaskControls();
    expect(el('orchestrator-peek-task-toggle').getAttribute('aria-controls')).toBe(
      el('orchestrator-peek-task-controls').id
    );
    expect(el('orchestrator-peek-task-controls').hidden).toBe(false);
    expect(el('orchestrator-peek-task-toggle').getAttribute('data-open')).toBe('true');
    expect(el('orchestrator-peek-task-controls').contains(el('agent-task-details'))).toBe(true);
    expect(el('orchestrator-peek-task-controls').querySelector('details')).toBeNull();
    expect(el('orchestrator-peek-conversation').textContent).toContain('message 1');
    expect(el('orchestrator-peek-task-controls').contains(el('orchestrator-peek-reply-input'))).toBe(false);
    await typeInto(taskNote(), 'Reviewed evidence');
    await openTaskControls();
    expect(el('orchestrator-peek-task-controls').hidden).toBe(true);
    await openTaskControls();
    await act(async () => el('orchestrator-peek-task-collapse').click());
    expect(el('orchestrator-peek-task-controls').hidden).toBe(true);
    expect(el('orchestrator-peek-task-toggle').getAttribute('aria-expanded')).toBe('false');
    await openTaskControls();
    expect(taskNote().value).toBe('Reviewed evidence');
    await act(async () => el('agent-task-accept-btn').click());
    expect(chat.taskAction).toHaveBeenCalledTimes(1);
    expect(chat.taskAction).toHaveBeenCalledWith('a1', { kind: 'accept', assessment: 'Reviewed evidence' });
    expect(query('agent-task-accept-btn')).toBeNull();
  });

  // Deny is covered in TaskDecisionPanel.test.tsx; this checks the drawer reaches the upgrade select.
  it('makes an escalation approval reachable with its exact decision', async () => {
    const workerTask: WorkerTask = {
      ...longTask(),
      state: {
        status: 'escalation-requested',
        reason: 'The current model needs help',
        evidence: ['Observed the missing capability'],
        decisionId: 'upgrade-one',
        requestedModelId: 'premium',
      },
    };
    chat.listModels.mockResolvedValue({ models: [{ id: 'premium', name: 'Approved premium' }] });
    chat.taskAction.mockResolvedValue({ id: 'a1', workerTask });
    await renderDrawer(
      agentFixture('a1', 'needs-you', {
        workerTask,
        orchestrationPolicy: {
          rootSessionId: 'parent',
          rootRunId: 'run',
          policy: {
            ...inheritancePolicy(),
            escalation: {
              mode: 'ask',
              allowedModels: ['premium'],
              allowedRoles: ['implementation'],
              maxAutomaticUpgrades: 0,
            },
          },
        },
      })
    );
    await openTaskControls();
    const selectRoot = el('agent-task-upgrade-select');
    const select = selectRoot.querySelector('button') ?? selectRoot;
    await act(async () => select.click());
    await act(async () => el('agent-task-upgrade-option-premium').click());
    await act(async () => el('agent-task-upgrade-btn').click());
    expect(chat.taskAction).toHaveBeenCalledWith('a1', {
      kind: 'upgrade',
      modelId: 'premium',
      decisionId: 'upgrade-one',
    });
    expect(chat.taskAction).toHaveBeenCalledTimes(1);
  });

  it('keeps blocked task revise and cancel reachable', async () => {
    const workerTask: WorkerTask = {
      ...longTask(),
      state: { status: 'blocked', reason: 'Need input', evidence: ['Observed missing detail'] },
    };
    chat.taskAction.mockResolvedValue({ id: 'a1', workerTask });
    await renderDrawer(agentFixture('a1', 'needs-you', { workerTask }));
    await openTaskControls();
    await typeInto(taskNote(), 'Use the documented interface');
    await act(async () => el('agent-task-revise-btn').click());
    expect(chat.taskAction).toHaveBeenLastCalledWith('a1', {
      kind: 'revise',
      contract: workerTask.contract,
      instruction: 'Use the documented interface',
    });
    await typeInto(taskNote(), 'Not needed any more');
    await act(async () => el('agent-task-cancel-btn').click());
    expect(chat.taskAction).toHaveBeenLastCalledWith('a1', { kind: 'cancel', reason: 'Not needed any more' });
  });

  it('keeps cancellation reachable while the task is running', async () => {
    const workerTask: WorkerTask = { ...longTask(), state: { status: 'running' } };
    chat.taskAction.mockResolvedValue({
      id: 'a1',
      workerTask: { ...workerTask, state: { status: 'canceled', reason: 'Canceled by user.' } },
    });
    await renderDrawer(agentFixture('a1', 'working', { workerTask }));
    await openTaskControls();
    await act(async () => el('agent-task-cancel-btn').click());
    expect(chat.taskAction).toHaveBeenCalledWith('a1', { kind: 'cancel', reason: 'Canceled by user.' });
  });

  it('starts closed with a fresh assessment when selecting another agent', async () => {
    await renderDrawer(agentFixture('a1', 'needs-you', { workerTask: longTask() }));
    await openTaskControls();
    await typeInto(taskNote(), 'Only for the first agent');
    await renderDrawer(agentFixture('a2', 'needs-you', { workerTask: longTask() }));
    expect(el('orchestrator-peek-task-toggle').getAttribute('aria-expanded')).toBe('false');
    expect(query('agent-task-panel')).toBeNull();
    await openTaskControls();
    expect(taskNote().value).toBe('');
    expect(chat.taskAction).not.toHaveBeenCalled();
  });
});
