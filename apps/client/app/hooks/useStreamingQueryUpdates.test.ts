import { createElement, useState, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { IChatHistoryItem } from '@bike4mind/common';
import { buildChatHistory } from '@client/app/components/Session/buildChatHistory';
import { useStreamingMessageMerge } from '@client/app/components/Session/hooks/useStreamingMessageMerge';
import { IDLE_CHAT_COMPLETION } from './chatCompletionState';
import type { IChatCompletion } from './useSubscribeChatCompletion';
import { useStreamingQueryUpdates, withoutLiveToolSteps } from './useStreamingQueryUpdates';

const live = [{ id: 't1', name: 'web_search', parameters: {}, status: 'running' }];
const full = [{ id: 't1', name: 'web_search', parameters: {}, success: true, returnValue: '5 results' }];
const quest = (overrides: Record<string, unknown>) => ({ id: 'q1', sessionId: 's1', replies: ['Hi'], ...overrides });

type Frame = {
  quest?: { status?: string; prompt?: string; replies?: string[]; promptMeta?: Record<string, unknown> };
};

function setup() {
  let state: Frame = {};
  const client = new QueryClient();
  const { result } = renderHook(
    () =>
      useStreamingQueryUpdates({
        chatCompletionRef: { current: {} },
        setChatCompletion: next => {
          state = typeof next === 'function' ? next(state) : next;
        },
      }),
    { wrapper: ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children) }
  );
  return {
    client,
    send: (frame: unknown) => act(() => result.current.updateStreamingQuest(frame)),
    state: () => state,
  };
}

describe('live tool steps in streamed frames', () => {
  it('never holds them, so a stopped reply falls back to its stored steps', () => {
    const { send, state } = setup();
    send(quest({ status: 'running', promptMeta: { functionCalls: live, citables: [] } }));
    send(quest({ status: 'stopped' }));
    expect(state().quest?.status).toBe('stopped');
    expect(state().quest?.promptMeta).toEqual({ citables: [] });
  });

  it('keeps the full steps of the final frame', () => {
    const { send, state } = setup();
    send(quest({ status: 'running', promptMeta: { functionCalls: live } }));
    send(quest({ status: 'done', promptMeta: { functionCalls: full } }));
    expect(state().quest?.promptMeta?.functionCalls).toEqual(full);
  });

  it('returns a quest without live steps as it is', () => {
    const settled = quest({ promptMeta: { functionCalls: full } });
    expect(withoutLiveToolSteps(settled)).toBe(settled);
    expect(withoutLiveToolSteps(null)).toBeNull();
  });
});

describe('frames that leave fields out', () => {
  it('keeps the prompt an earlier frame carried', () => {
    const { client, send, state } = setup();
    client.setQueryData(['quests', 'individual', 's1', 'q1'], quest({ prompt: 'Hello' }));
    send(quest({ status: 'running', prompt: 'Hello' }));
    send(quest({ status: 'done', replies: ['Hi there'] }));
    expect(state().quest).toMatchObject({ prompt: 'Hello', replies: ['Hi there'] });
    expect(client.getQueryData(['quests', 'individual', 's1', 'q1'])).toMatchObject({
      prompt: 'Hello',
      replies: ['Hi there'],
    });
  });

  it('keeps the longer streamed text over an older saved copy after a frame without content', () => {
    const { send, state } = setup();
    send(quest({ status: 'running', replies: ['a long partial reply'] }));
    send({ id: 'q1', sessionId: 's1', status: 'running' });
    expect(state().quest?.replies).toEqual(['a long partial reply']);
    send(quest({ status: 'running', replies: ['a long'] }));
    expect(state().quest?.replies).toEqual(['a long partial reply']);
  });
});

describe('the chat list across a finished reply', () => {
  const KEY = ['quests', 'session', 's1'];
  type Pages = { pages: { data: IChatHistoryItem[] }[]; pageParams: number[] };
  const pagesOf = (...data: unknown[]) => ({ pages: [{ data }], pageParams: [1] }) as unknown as Pages;
  const older = quest({ id: 'q0', prompt: 'Before', replies: ['Old'], status: 'done', type: 'message' });

  /** One tab: frames go through the cache and the streaming merge to the rows the chat list shows. */
  function openTab(...cached: unknown[]) {
    const client = new QueryClient();
    client.setQueryData(KEY, pagesOf(...cached));
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(
      () => {
        const [chatCompletion, setChatCompletion] = useState<IChatCompletion>(IDLE_CHAT_COMPLETION);
        const updates = useStreamingQueryUpdates({ chatCompletionRef: { current: {} }, setChatCompletion });
        const flattenQuests = client.getQueryData<Pages>(KEY)!.pages.flatMap(page => page.data);
        const merge = useStreamingMessageMerge({
          sessionId: 's1',
          viewerId: 'u1',
          flattenQuests,
          chatCompletion,
          setChatCompletion,
        });
        return { ...updates, rows: buildChatHistory(flattenQuests, { showPinnedOnly: false, ...merge }) };
      },
      { wrapper }
    );
    return {
      send: (frame: unknown) => act(() => result.current.updateStreamingQuest(frame)),
      shown: () => result.current.rows.map(row => [row.id, row.prompt, row.replies?.join('')]),
    };
  }

  const before = ['q0', 'Before', 'Old'];

  it('keeps the message in a tab that did not send it', () => {
    const tab = openTab(older);
    tab.send(quest({ status: 'running', prompt: 'Hello' }));
    expect(tab.shown()).toEqual([['q1', 'Hello', 'Hi'], before]);
    tab.send(quest({ status: 'running', replies: ['Hi there'] }));
    expect(tab.shown()).toEqual([['q1', 'Hello', 'Hi there'], before]);
    tab.send(quest({ status: 'done', replies: ['Hi there, friend'] }));
    expect(tab.shown()).toEqual([['q1', 'Hello', 'Hi there, friend'], before]);
  });

  it('shows the message once in the tab that sent it', () => {
    const tab = openTab(quest({ id: 'optimistic-quest-s1', prompt: 'Hello', replies: [], status: 'running' }), older);
    tab.send(quest({ status: 'running', prompt: 'Hello' }));
    expect(tab.shown()).toEqual([['q1', 'Hello', 'Hi'], before]);
    tab.send(quest({ status: 'done', replies: ['Hi there'] }));
    expect(tab.shown()).toEqual([['q1', 'Hello', 'Hi there'], before]);
  });

  it('keeps the streamed text when the final frame carries none', () => {
    const tab = openTab(older);
    tab.send(quest({ status: 'running', prompt: 'Hello' }));
    tab.send(quest({ status: 'done', replies: undefined }));
    expect(tab.shown()).toEqual([['q1', 'Hello', 'Hi'], before]);
  });

  it('keeps the streamed reply when no frame carried the prompt', () => {
    const tab = openTab(older);
    tab.send(quest({ status: 'running' }));
    tab.send(quest({ status: 'done', replies: ['Hi there'] }));
    expect(tab.shown()).toEqual([['q1', '', 'Hi there'], before]);
  });

  it('does not give one message the prompt of another', () => {
    const tab = openTab(older);
    tab.send(quest({ status: 'running', prompt: 'Hello' }));
    tab.send(quest({ id: 'q2', status: 'done', replies: ['Other'] }));
    expect(tab.shown()).not.toContainEqual(['q2', 'Hello', 'Other']);
  });
});
