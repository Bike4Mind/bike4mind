// @vitest-environment jsdom
import { chatBackedHostBridge } from '../../__fixtures__/chatBackedHostBridge';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatHeldRelay,
  ChatProject,
  ChatSessionStatus,
  ChatSessionSummary,
  ChatStreamEvent,
  ChatToolCall,
} from '@shared/chat';
import type { WorkerTask } from '@shared/orchestration';
import { sessionFixture } from '../orchestrator/sessionFixture';
import { createThemedMount, el, query } from '../orchestrator/testUtils';
import { AgentsPlace } from './AgentsPlace';
import { WAITING_FALLBACK_DETAIL, agentsBoard } from './agentsBoard';

const listeners = new Set<(event: ChatStreamEvent) => void>();
const emit = (event: ChatStreamEvent) =>
  act(async () => {
    for (const listener of [...listeners]) listener(event);
  });
const chat = {
  getSession: vi.fn(),
  getHeldRelays: vi.fn(),
  respondToApproval: vi.fn(),
  answerTaskDecision: vi.fn(),
  resolveHeldRelay: vi.fn(),
  onStreamEvent: (listener: (event: ChatStreamEvent) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
const onOpen = vi.fn();
const themed = createThemedMount();

/** What each session's transcript holds parked at the gate, by session id. */
let parked: Record<string, ChatToolCall[]> = {};
let held: Record<string, ChatHeldRelay[]> = {};

const call = (approvalId: string, name: string, input: Record<string, unknown>): ChatToolCall => ({
  id: `call-${approvalId}`,
  name,
  input,
  status: 'awaiting-approval',
  approvalId,
});
const shell = (approvalId: string, command = `echo ${approvalId}`) => ({
  ...call(approvalId, 'bash_execute', { command }),
  approvalDetail: command,
});
const option = (label: string) => ({ label, description: `About ${label}` });
const ask = (approvalId: string) =>
  call(approvalId, 'ask_user', {
    questions: [
      { header: 'Branch', question: 'Which branch?', options: [option('main'), option('develop')] },
      { header: 'Checks', question: 'Which checks?', multiSelect: true, options: [option('Unit'), option('E2E')] },
    ],
  });
const relay = (sessionId: string, id: string): ChatHeldRelay => ({
  id,
  sessionId,
  text: `held ${id}`,
  heldAt: '2026-10-01T00:00:00.000Z',
  reason: 'other-project',
  relay: { fromSessionId: 'x', fromTitle: 'Sender', hops: 1 },
});
const blocked = {
  resolvedDecisions: [],
  state: {
    status: 'blocked',
    reason: 'Needs a choice',
    evidence: [],
    decision: {
      id: 'd1',
      askedAt: '2026-10-01T00:00:00.000Z',
      question: { header: 'Base', question: 'Which base?', options: [option('main'), option('develop')] },
    },
  },
} as unknown as WorkerTask;

const at = (minute: number) => `2026-10-01T00:${String(minute).padStart(2, '0')}:00.000Z`;
const session = (id: string, minute: number, extra: Partial<ChatSessionSummary> = {}) =>
  sessionFixture(id, undefined, { title: `Session ${id}`, updatedAt: at(minute), ...extra });

async function render(
  sessions: ChatSessionSummary[],
  waiting = sessions.map(entry => entry.id),
  unread: string[] = []
) {
  const statuses = new Map<string, ChatSessionStatus>(waiting.map(id => [id, 'needs-action']));
  await themed.render(
    <AgentsPlace
      groups={agentsBoard(sessions, statuses, new Set(unread))}
      onOpen={onOpen}
      onMarkRead={() => undefined}
    />
  );
  await act(async () => undefined);
}

const within = (sessionId: string, testId: string) => {
  const found = el(`agents-place-entry-requests-${sessionId}`).querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`no ${testId} in ${sessionId}`);
  return found;
};
const cardIds = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid="decision-card"]')].map(card => card.dataset.decisionId);
const click = (element: HTMLElement) => act(async () => element.click());
const typeOther = (input: HTMLElement, text: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const raise = (sessionId: string, raised: ChatToolCall) => {
  parked[sessionId] = [...(parked[sessionId] ?? []), raised];
  return emit({ type: 'tool-start', sessionId, messageId: 'r', call: raised });
};

beforeEach(() => {
  vi.clearAllMocks();
  listeners.clear();
  parked = {};
  held = {};
  chat.getSession.mockImplementation(async (id: string) => ({
    messages: [{ id: 'r', role: 'assistant', content: '', createdAt: at(0), toolCalls: parked[id] ?? [] }],
  }));
  chat.getHeldRelays.mockImplementation(async (id: string) => held[id] ?? []);
  chat.respondToApproval.mockResolvedValue(undefined);
  chat.answerTaskDecision.mockResolvedValue(undefined);
  chat.resolveHeldRelay.mockResolvedValue(undefined);
  (window as unknown as { b4m: unknown }).b4m = { host: chatBackedHostBridge(), chat };
});

afterEach(() => {
  themed.unmount();
  vi.useRealTimers();
});

describe('AgentsPlace requests', () => {
  it('shows every request of a session, and answers one without leaving the page', async () => {
    parked.a = [shell('p1', 'git push'), ask('p2')];
    held.a = [relay('a', 'h1')];
    await render([session('a', 1, { workerTask: blocked })]);
    expect(cardIds()).toEqual(['approval:p1', 'approval:p2', 'question:d1', 'held:h1']);
    expect(el('agents-place-entry-requests-a').textContent).toContain('git push');
    expect(query('agents-place-entry-detail-a')).toBeNull();

    parked.a = [ask('p2')];
    await click(within('a', 'chat-tool-deny'));
    expect(chat.respondToApproval).toHaveBeenCalledWith('p1', { decision: 'deny' });
    expect(cardIds()).toEqual(['approval:p2', 'question:d1', 'held:h1']);
    expect(query('decision-card-answered-elsewhere')).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('answers several questions at once, with a multi-select and typed text', async () => {
    parked.a = [ask('p1')];
    await render([session('a', 1, { mode: 'chat' })]);
    await typeOther(within('a', 'chat-question-other-input-0'), 'release');
    await click(within('a', 'chat-question-option-1-0'));
    await click(within('a', 'chat-question-option-1-1'));
    await click(within('a', 'chat-question-submit'));
    expect(chat.respondToApproval).toHaveBeenCalledWith('p1', {
      decision: 'once',
      answers: [{ selected: [], other: 'release' }, { selected: ['Unit', 'E2E'] }],
    });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('answers folder requests, worker questions and held messages', async () => {
    parked.f = [
      { ...call('p1', 'request_directory', { path: '/work/lib', reason: 'To read it' }), approvalDetail: '/work/lib' },
    ];
    held.h = [relay('h', 'h1')];
    await render([session('f', 3, { mode: 'studio' }), session('w', 2, { workerTask: blocked }), session('h', 1)]);
    expect(within('f', 'chat-directory-request-path').textContent).toBe('/work/lib');
    await click(within('f', 'chat-directory-request-add-btn'));
    expect(chat.respondToApproval).toHaveBeenCalledWith('p1', { decision: 'once' });
    await click(within('w', 'chat-question-skip'));
    expect(chat.answerTaskDecision).toHaveBeenCalledWith('w', 'd1', { status: 'skipped' });
    await click(within('h', 'held-relay-deliver-btn'));
    expect(chat.resolveHeldRelay).toHaveBeenCalledWith('h', 'h1', true);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('sends a request that collects secrets to its session', async () => {
    parked.a = [call('p1', 'mcp_add_server', { name: 'db' })];
    await render([session('a', 1)]);
    expect(query('mcp-request-card')).toBeNull();
    await click(within('a', 'decision-card-review-btn'));
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('opens the session from its row, whose button holds no other control', async () => {
    parked.a = [ask('p1')];
    await render([session('a', 1)]);
    const row = el('agents-place-entry-a');
    expect(row.querySelector('button, input, [role="radio"], [role="checkbox"]')).toBeNull();
    await click(within('a', 'chat-question-option-0-0'));
    expect(onOpen).not.toHaveBeenCalled();
    await click(row);
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('says a request was answered elsewhere and takes its buttons away', async () => {
    parked.a = [shell('p1'), ask('p2')];
    await render([session('a', 1)]);
    vi.useFakeTimers();
    parked.a = [ask('p2')];
    await emit({ type: 'tool-start', sessionId: 'a', messageId: 'r', call: { ...shell('p1'), status: 'running' } });
    expect(within('a', 'decision-card-answered-elsewhere')).toBeTruthy();
    expect(query('chat-tool-deny')).toBeNull();
    await act(async () => vi.advanceTimersByTime(4000));
    expect(cardIds()).toEqual(['approval:p2']);
  });

  it('leaves the keyboard with the card being answered when another request arrives', async () => {
    parked.a = [ask('p1')];
    await render([session('a', 2), session('b', 1)]);
    const picked = within('a', 'chat-question-option-0-1');
    await click(picked);
    act(() => picked.focus());
    await raise('b', ask('p2'));
    await raise('a', call('p3', 'request_directory', { path: '/work/lib', reason: 'r' }));
    expect(cardIds()).toEqual(['approval:p1', 'approval:p3', 'approval:p2']);
    expect(document.activeElement).toBe(picked);
  });

  it('keeps a half-given answer through a re-read, a failed read and a reorder', async () => {
    parked.a = [ask('p1')];
    parked.b = [shell('p2')];
    await render([session('a', 5), session('b', 1)]);
    await click(within('a', 'chat-question-option-1-1'));
    const typed = within('a', 'chat-question-other-input-0') as HTMLInputElement;
    await typeOther(typed, 'release');
    act(() => typed.focus());
    const intact = () => {
      expect(within('a', 'chat-question-other-input-0')).toBe(typed);
      expect(typed.value).toBe('release');
      expect(within('a', 'chat-question-option-1-1').getAttribute('aria-checked')).toBe('true');
      expect(document.activeElement).toBe(typed);
    };

    let finish: (value: unknown) => void = () => undefined;
    chat.getSession.mockReturnValueOnce(new Promise(resolve => (finish = resolve)));
    await render([session('a', 6), session('b', 1)]);
    intact();
    await act(async () => finish({ messages: [{ id: 'r', role: 'assistant', content: '', toolCalls: parked.a }] }));
    intact();

    chat.getSession.mockRejectedValueOnce(new Error('disk gone'));
    await render([session('a', 7), session('b', 1)]);
    expect(el('agents-place-entry-error-a').textContent).toContain('disk gone');
    intact();

    await render([session('a', 7), session('b', 9)]);
    expect(cardIds()).toEqual(['approval:p2', 'approval:p1']);
    intact();
  });

  it('keeps a usable row, with the error, when the requests cannot be loaded', async () => {
    chat.getSession.mockRejectedValue(new Error('disk gone'));
    await render([session('a', 1)]);
    expect(el('agents-place-entry-error-a').textContent).toContain('disk gone');
    expect(el('agents-place-entry-detail-a').textContent).toBe(WAITING_FALLBACK_DETAIL);
    await click(el('agents-place-entry-a'));
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('keeps the plain row for a session whose only decision is to rerun its last turn', async () => {
    chat.getSession.mockResolvedValue({
      messages: [
        { id: 'p', role: 'user', content: 'go', createdAt: at(0) },
        { id: 'r', role: 'assistant', content: '', error: 'Network down', createdAt: at(0) },
      ],
    });
    await render([session('a', 1)]);
    expect(query('decision-card')).toBeNull();
    expect(el('agents-place-entry-detail-a').textContent).toBe(WAITING_FALLBACK_DETAIL);
  });

  it('reads only waiting sessions, each on its own, and stops with the page', async () => {
    const sessions = Array.from({ length: 300 }, (_, index) => session(`s${index}`, 1));
    await render(sessions, ['s1', 's2'], ['s3']);
    expect(chat.getSession.mock.calls.map(([id]) => id)).toEqual(['s1', 's2']);
    chat.getSession.mockClear();

    await emit({ type: 'delta', sessionId: 's1', messageId: 'r', text: 'x' });
    expect(chat.getSession).not.toHaveBeenCalled();
    await raise('s1', shell('p1'));
    expect(chat.getSession.mock.calls.map(([id]) => id)).toEqual(['s1']);
    chat.getSession.mockClear();

    themed.unmount();
    await raise('s1', shell('p2'));
    expect(chat.getSession).not.toHaveBeenCalled();
  });

  it('heads rows with their project, and keeps a half-given answer when the project arrives late', async () => {
    parked.a = [ask('p1')];
    await render([session('a', 2), session('b', 1)]);
    expect(query('agents-place-project')).toBeNull();
    const typed = within('a', 'chat-question-other-input-0') as HTMLInputElement;
    await typeOther(typed, 'release');

    const project = { directory: '/work/app', name: 'app' } as ChatProject;
    await render([session('a', 2, { project }), session('b', 3)]);
    const headers = [...document.querySelectorAll('[data-testid="agents-place-project"]')];
    expect(headers.map(header => header.textContent)).toEqual(['app', 'No project']);
    expect(within('a', 'chat-question-other-input-0')).toBe(typed);
    expect(typed.value).toBe('release');
  });

  it('drops the row once its session waits on nothing', async () => {
    parked.a = [shell('p1')];
    await render([session('a', 1)]);
    await click(within('a', 'chat-tool-deny'));
    await render([session('a', 1)], []);
    expect(el('agents-place-empty')).toBeTruthy();
  });
});
