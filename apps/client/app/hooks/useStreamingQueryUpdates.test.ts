import { createElement, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { useStreamingQueryUpdates, withoutLiveToolSteps } from './useStreamingQueryUpdates';

const live = [{ id: 't1', name: 'web_search', parameters: {}, status: 'running' }];
const full = [{ id: 't1', name: 'web_search', parameters: {}, success: true, returnValue: '5 results' }];
const quest = (overrides: Record<string, unknown>) => ({ id: 'q1', sessionId: 's1', replies: ['Hi'], ...overrides });

type Frame = { quest?: { status?: string; promptMeta?: Record<string, unknown> } };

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
  return { send: (frame: unknown) => act(() => result.current.updateStreamingQuest(frame)), state: () => state };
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
