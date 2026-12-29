import { createElement, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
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
