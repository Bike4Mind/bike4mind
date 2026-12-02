// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { IMessageDataToClient } from '@bike4mind/common';
import useSessionLayout, { type ArtifactData } from '@client/app/hooks/useSessionLayout';
import { useOpenArtifactFollowsReplies } from './useOpenArtifactFollowsReplies';

const SESSION_ID = 'session-A';

const h = vi.hoisted(() => ({ cachedIds: new Map<string, string>() }));

vi.mock('@client/app/components/Session/artifacts/ArtifactIdResolver', () => ({
  getCachedArtifactId: (type: string, identifier: string, sessionId?: string) =>
    h.cachedIds.get(`${sessionId}|${type}|${identifier}`) ?? null,
  findArtifactIdForIdentifier: async (type: string, identifier: string, sessionId?: string) =>
    h.cachedIds.get(`${sessionId}|${type}|${identifier}`) ?? null,
}));

type Callback = (message: IMessageDataToClient) => Promise<void>;

const makeSocket = () => {
  const callbacks = new Set<Callback>();
  const subscribeToAction = vi.fn((action: string, callback: Callback) => {
    if (action === 'streamed_chat_completion') callbacks.add(callback);
    return () => {
      callbacks.delete(callback);
    };
  });
  const deliver = async (reply: string, questId = 'quest-2') => {
    const message = {
      action: 'streamed_chat_completion',
      quest: { id: questId, sessionId: SESSION_ID, status: 'done', replies: [reply] },
    } as unknown as IMessageDataToClient;
    await act(async () => {
      await Promise.all([...callbacks].map(callback => callback(message)));
    });
  };
  return { subscribeToAction, deliver, callbacks };
};

const openTab = (tab: ArtifactData) =>
  useSessionLayout.setState({ layout: 'vertical', recentArtifacts: [tab], artifactData: undefined });

describe('useOpenArtifactFollowsReplies', () => {
  beforeEach(() => {
    h.cachedIds.clear();
    useSessionLayout.setState({ layout: 'vertical', recentArtifacts: [], artifactData: undefined });
  });

  it('swaps an open SVG tab to the version a finished reply carries', async () => {
    h.cachedIds.set(`${SESSION_ID}|svg|logo`, 'svg-1');
    openTab({
      type: 'svg',
      id: 'svg-1',
      mimeType: 'image/svg+xml',
      content: { id: 'svg-1', title: 'Logo', content: '<svg>1</svg>' },
    } as ArtifactData);
    const socket = makeSocket();
    renderHook(() =>
      useOpenArtifactFollowsReplies({
        sessionId: SESSION_ID,
        shownItemId: 'svg-1',
        subscribeToAction: socket.subscribeToAction,
      })
    );

    await socket.deliver(
      '<artifact identifier="logo" type="image/svg+xml" title="Logo">\n<svg><circle r="2"/></svg>\n</artifact>'
    );

    expect(useSessionLayout.getState().artifactData).toMatchObject({
      id: 'svg-1',
      content: { id: 'svg-1', content: '<svg><circle r="2"/></svg>' },
    });
  });

  it('leaves a code tab alone, since its card reshapes the source', async () => {
    h.cachedIds.set(`${SESSION_ID}|code|script`, 'code-1');
    const tab = {
      type: 'code',
      id: 'code-1',
      mimeType: 'application/vnd.ant.code',
      content: { title: 'Script', description: '', language: 'python', code: 'print(1)', lineCount: 1 },
    } as ArtifactData;
    openTab(tab);
    const socket = makeSocket();
    renderHook(() =>
      useOpenArtifactFollowsReplies({
        sessionId: SESSION_ID,
        shownItemId: 'code-1',
        subscribeToAction: socket.subscribeToAction,
      })
    );

    await socket.deliver(
      '<artifact identifier="script" type="application/vnd.ant.code" language="python" title="Script">\nprint(2)\n</artifact>'
    );

    expect(useSessionLayout.getState().artifactData).toBeUndefined();
    expect(useSessionLayout.getState().recentArtifacts[0]).toBe(tab);
  });

  it('does not subscribe without a session and unsubscribes on unmount', () => {
    const socket = makeSocket();
    const { rerender, unmount } = renderHook(
      ({ sessionId }: { sessionId: string | null }) =>
        useOpenArtifactFollowsReplies({
          sessionId,
          shownItemId: undefined,
          subscribeToAction: socket.subscribeToAction,
        }),
      { initialProps: { sessionId: null as string | null } }
    );
    expect(socket.subscribeToAction).not.toHaveBeenCalled();

    rerender({ sessionId: SESSION_ID });
    expect(socket.callbacks.size).toBe(1);

    unmount();
    expect(socket.callbacks.size).toBe(0);
  });
});
