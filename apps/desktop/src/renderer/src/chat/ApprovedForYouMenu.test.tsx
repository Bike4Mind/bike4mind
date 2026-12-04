// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatToolCall } from '@shared/chat';
import type { PermissionsState } from '@shared/permissions';
import { ApprovedForYouMenu, judgeAllows } from './ApprovedForYouMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function judged(id: string, decidedAt: string, rules?: string[]): ChatToolCall {
  return {
    id,
    name: 'bash_execute',
    input: { command: `git ${id}` },
    status: 'done',
    approval: {
      outcome: 'allowed',
      decidedBy: {
        kind: 'judge',
        model: 'm',
        risk: 'low',
        authorized: 'explicit',
        reason: `Reason for ${id}.`,
        ms: 5,
        cached: false,
        ...(rules ? { rules } : {}),
      },
      asked: false,
      decidedAt,
    },
  };
}

function reply(toolCalls: ChatToolCall[]): ChatMessage {
  return { id: `m-${toolCalls[0]?.id ?? 'x'}`, role: 'assistant', content: '', createdAt: '', toolCalls };
}

const userAllowed: ChatToolCall = {
  id: 'clicked',
  name: 'bash_execute',
  input: { command: 'ls' },
  status: 'done',
  approval: { outcome: 'allowed', decidedBy: { kind: 'user', answer: 'once' }, asked: true, decidedAt: '' },
};

const state = (ask: string[]): PermissionsState => ({
  shareClaudeCode: false,
  user: [{ rule: 'Bash(ls:*)', list: 'allow' }, ...ask.map(rule => ({ rule, list: 'ask' as const }))],
  projects: [],
  claudeCode: [],
});

describe('judgeAllows', () => {
  it('lists only judge allows, newest first', () => {
    const messages = [
      reply([judged('status', '2026-12-01T10:00:00.000Z'), userAllowed]),
      reply([judged('push', '2026-12-01T10:05:00.000Z')]),
    ];
    expect(judgeAllows(messages).map(allow => allow.call.id)).toEqual(['push', 'status']);
  });
});

describe('ApprovedForYouMenu', () => {
  let container: HTMLDivElement;
  let root: Root;
  const getState = vi.fn<() => Promise<PermissionsState>>();
  const setRules = vi.fn();

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    getState.mockReset();
    setRules.mockReset();
    Object.assign(window, { b4m: { permissions: { getState, setRules } } });
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const byTestId = (testId: string) => document.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`);
  const open = (messages: ChatMessage[]) => {
    act(() => root.render(<ApprovedForYouMenu messages={messages} />));
    act(() => byTestId('chat-approved-for-you-pill')[0].click());
  };

  it('renders nothing until the judge has allowed a call', () => {
    act(() => root.render(<ApprovedForYouMenu messages={[reply([userAllowed])]} />));
    expect(container.innerHTML).toBe('');
  });

  it('counts the allows and lists each with its reason', () => {
    open([reply([judged('status', '2026-12-01T10:00:00.000Z'), judged('push', '2026-12-01T10:05:00.000Z')])]);
    expect(byTestId('chat-approved-for-you-pill')[0].textContent).toBe('Approved for you \u00b7 2');
    const items = byTestId('chat-approved-for-you-item');
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain('$ git push');
    expect(items[0].textContent).toContain('Reason for push.');
    expect(document.body.textContent).toContain('Approved for you in this chat');
  });

  it('offers "Ask next time" only for a call with rules to save', () => {
    open([reply([judged('status', '2026-12-01T10:00:00.000Z')])]);
    expect(byTestId('chat-approved-for-you-ask-next-time')).toHaveLength(0);
  });

  it('adds the rules to the user ask list once each and says it is done', async () => {
    getState.mockResolvedValue(state(['Bash(git push:*)']));
    setRules.mockResolvedValue({ ok: true, state: state([]) });
    open([reply([judged('push', '2026-12-01T10:05:00.000Z', ['Bash(git push:*)', 'Bash(git fetch:*)'])])]);
    await act(async () => byTestId('chat-approved-for-you-ask-next-time')[0].click());
    expect(setRules).toHaveBeenCalledExactlyOnceWith(
      { kind: 'user' },
      { allow: ['Bash(ls:*)'], ask: ['Bash(git push:*)', 'Bash(git fetch:*)'], deny: [] }
    );
    expect(byTestId('chat-approved-for-you-saved')[0].textContent).toBe('Will ask next time');
  });

  it('shows why the rule was not saved', async () => {
    getState.mockResolvedValue(state([]));
    setRules.mockResolvedValue({ ok: false, error: 'rule does not parse' });
    open([reply([judged('push', '2026-12-01T10:05:00.000Z', ['Bash(git push:*)'])])]);
    await act(async () => byTestId('chat-approved-for-you-ask-next-time')[0].click());
    expect(byTestId('chat-approved-for-you-error')[0].textContent).toContain('rule does not parse');
    expect(byTestId('chat-approved-for-you-ask-next-time')).toHaveLength(1);
  });

  it('shows a thrown failure too', async () => {
    getState.mockRejectedValue(new Error('ipc gone'));
    open([reply([judged('push', '2026-12-01T10:05:00.000Z', ['Bash(git push:*)'])])]);
    await act(async () => byTestId('chat-approved-for-you-ask-next-time')[0].click());
    expect(byTestId('chat-approved-for-you-error')[0].textContent).toContain('ipc gone');
  });
});
