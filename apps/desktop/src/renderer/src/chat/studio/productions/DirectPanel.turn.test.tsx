// @vitest-environment jsdom
import { chatBackedHostBridge } from '../../../__fixtures__/chatBackedHostBridge';
import { act, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatStreamEvent, ChatToolCall } from '@shared/chat';
import { createThemedMount, el, query, typeInto } from '../../orchestrator/testUtils';
import { DirectPanel } from './DirectPanel';

const threadRendered = vi.hoisted(() => vi.fn());
vi.mock('../../MessageThread', async importOriginal => {
  const actual = await importOriginal<typeof import('../../MessageThread')>();
  return {
    ...actual,
    MessageThread: (props: ComponentProps<typeof actual.MessageThread>) => {
      threadRendered();
      return <actual.MessageThread {...props} />;
    },
  };
});
vi.mock('../../useSkills', () => ({ useSkills: () => undefined, skillsSourceFor: () => ({ kind: 'local' }) }));

const themed = createThemedMount();
let emit: (event: ChatStreamEvent) => void = () => undefined;
const chat = {
  onStreamEvent: vi.fn((listener: (event: ChatStreamEvent) => void) => {
    emit = listener;
    return () => undefined;
  }),
  onQueueChanged: vi.fn(() => () => undefined),
  onAttachmentUploadProgress: vi.fn(() => () => undefined),
  getSession: vi.fn(),
  getQueuedMessages: vi.fn(),
  sendMessage: vi.fn(),
  stopReply: vi.fn(),
  respondToApproval: vi.fn(),
};

const prompt: ChatMessage = { id: 'p1', role: 'user', content: 'go', createdAt: '2026-10-01T00:00:00.000Z' };
const reply = (extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: 'r1',
  role: 'assistant',
  content: '',
  createdAt: '2026-10-01T00:00:01.000Z',
  ...extra,
});
const idle = (...messages: ChatMessage[]) => chat.getSession.mockResolvedValue({ id: 's1', messages });
const working = (extra: Partial<ChatMessage> = {}) =>
  chat.getSession.mockResolvedValue({
    id: 's1',
    messages: [prompt, reply(extra)],
    replyInFlight: { messageId: 'r1', startedAt: Date.now() },
  });

const render = (starting = false) =>
  themed.render(
    <DirectPanel
      sessionId="s1"
      starting={starting}
      onRunningChange={() => undefined}
      onProductionChanged={() => undefined}
      onClose={() => undefined}
    />
  );
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const emitAndRead = async (event: ChatStreamEvent) => {
  await act(async () => emit(event));
  await advance(250);
};
const input = () => el('orchestrator-peek-reply-input') as HTMLTextAreaElement;
const button = () => el('orchestrator-peek-send-btn') as HTMLButtonElement;
const press = (key: string) =>
  act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
const statusText = () => el('chat-turn-status-text').textContent;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  chat.getQueuedMessages.mockResolvedValue([]);
  chat.sendMessage.mockResolvedValue({ ok: true, messageId: 'r1' });
  chat.stopReply.mockResolvedValue(undefined);
  (window as unknown as { b4m: unknown }).b4m = { host: chatBackedHostBridge(), chat };
});

afterEach(() => {
  themed.unmount();
  vi.useRealTimers();
});

describe('the Direct chat turn status', () => {
  it('shows from the send, before any output, and hands over to the turn', async () => {
    idle();
    await render();
    expect(query('chat-turn-status')).toBeNull();
    let accept: (result: unknown) => void = () => undefined;
    chat.sendMessage.mockReturnValue(new Promise(resolve => (accept = resolve)));
    await typeInto(input(), 'go');
    await press('Enter');
    expect(statusText()).toContain('Starting...');
    await advance(3000);
    expect(statusText()).toContain('3s');

    working();
    await act(async () => accept({ ok: true, messageId: 'r1' }));
    expect(statusText()).toContain('Thinking...');
  });

  it('drops the status when the send is refused', async () => {
    idle(prompt);
    chat.sendMessage.mockResolvedValue({ ok: false, error: 'Signed out' });
    await render();
    await typeInto(input(), 'go');
    await press('Enter');
    expect(el('orchestrator-peek-error').textContent).toBe('Signed out');
    expect(query('chat-turn-status')).toBeNull();
  });

  it('covers a first message sent from outside the panel', async () => {
    idle();
    await render(true);
    expect(statusText()).toContain('Starting...');
    working();
    await render(false);
    expect(statusText()).toContain('Thinking...');
  });

  it('covers a compaction that runs before the turn starts', async () => {
    idle(prompt);
    await render();
    await emitAndRead({ type: 'auto-compact', sessionId: 's1', running: true });
    expect(statusText()).toContain('Compacting conversation');
    await emitAndRead({ type: 'auto-compact', sessionId: 's1', running: false });
    expect(query('chat-turn-status')).toBeNull();
  });

  it('keeps ticking through a long silence without re-rendering the thread', async () => {
    working();
    await render();
    const renders = threadRendered.mock.calls.length;
    await advance(180_000);
    expect(statusText()).toContain('3m 0s');
    expect(threadRendered).toHaveBeenCalledTimes(renders);
  });

  it.each([
    ['finishes', { type: 'done', sessionId: 's1', messageId: 'r1', content: 'ok' }, { content: 'ok' }],
    ['fails', { type: 'error', sessionId: 's1', messageId: 'r1', message: 'Down' }, { error: 'Down' }],
    [
      'is stopped',
      { type: 'done', sessionId: 's1', messageId: 'r1', content: '', stopReason: 'aborted' },
      { stopReason: 'aborted' },
    ],
  ])('goes away when the turn %s', async (_name, event, settled) => {
    working();
    await render();
    expect(query('chat-turn-status')).not.toBeNull();
    idle(prompt, reply(settled));
    await emitAndRead(event as ChatStreamEvent);
    expect(query('chat-turn-status')).toBeNull();
    expect(button().dataset.composerAction).toBe('send');
  });

  it('hides while the turn waits on the user, and returns once they answer', async () => {
    const call: ChatToolCall = {
      id: 'c1',
      name: 'bash_execute',
      input: { command: 'ls' },
      status: 'awaiting-approval',
      approvalId: 'ap-1',
      approvalDetail: 'ls',
    };
    working({ toolCalls: [call] });
    await render();
    expect(el('session-turn-status').hidden).toBe(true);
    const answered: ChatToolCall = { ...call, status: 'running', approvalId: undefined };
    working({ toolCalls: [answered] });
    await emitAndRead({ type: 'tool-start', sessionId: 's1', messageId: 'r1', call: answered });
    expect(el('session-turn-status').hidden).toBe(false);
  });
});

describe('the Direct chat button', () => {
  it('is Send while idle, disabled until there is something to send', async () => {
    idle(prompt, reply({ content: 'ok' }));
    await render();
    expect(button().dataset.composerAction).toBe('send');
    expect(button().getAttribute('aria-label')).toBe('Send message');
    expect(button().disabled).toBe(true);
    await typeInto(input(), 'more');
    expect(button().disabled).toBe(false);
  });

  it('is Stop while running with an empty composer, and Enter never triggers it', async () => {
    working();
    await render();
    expect(button().dataset.composerAction).toBe('stop');
    expect(button().getAttribute('aria-label')).toBe('Stop generating');
    expect(button().disabled).toBe(false);
    await press('Enter');
    expect(chat.stopReply).not.toHaveBeenCalled();
    await act(async () => button().click());
    expect(chat.stopReply).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('is Queue while running with text, and Escape still stops the turn', async () => {
    working();
    await render();
    await typeInto(input(), 'use the second clip');
    expect(button().dataset.composerAction).toBe('queue');
    expect(button().getAttribute('aria-label')).toBe('Queue message');
    await press('Escape');
    expect(chat.stopReply).toHaveBeenCalledExactlyOnceWith('s1');
    await act(async () => button().click());
    expect(chat.sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'use the second clip' }));
    expect(chat.stopReply).toHaveBeenCalledTimes(1);
  });
});
