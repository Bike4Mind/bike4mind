import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';

import { composerDraftSessionId, useMessageDraft } from './useMessageDraft';
import { NEW_NOTEBOOK_DRAFT_KEY } from '@client/app/hooks/useChatInput';

// useMessageDraft reads the live input via useChatInput.getState().chatInputValue.
const h = vi.hoisted(() => ({ chatInputValue: '' }));
vi.mock('@client/app/hooks/useChatInput', async importActual => {
  const actual = await importActual<typeof import('@client/app/hooks/useChatInput')>();
  return {
    ...actual,
    useChatInput: { getState: () => ({ chatInputValue: h.chatInputValue }) },
  };
});

function setup(drafts: Record<string, string> = {}) {
  const store = { ...drafts };
  const setChatInputValue = vi.fn((v: string) => {
    h.chatInputValue = v;
  });
  const setDraft = vi.fn((id: string, v: string) => {
    store[id] = v;
  });
  const getDraft = vi.fn((id: string) => store[id] ?? '');
  const clearDraft = vi.fn((id: string) => {
    delete store[id];
  });
  return { store, setChatInputValue, setDraft, getDraft, clearDraft };
}

describe('useMessageDraft', () => {
  beforeEach(() => {
    h.chatInputValue = '';
  });

  it('restores a saved draft for the session on first mount', () => {
    const { setChatInputValue, setDraft, getDraft, clearDraft } = setup({ s1: 'hello' });
    renderHook(() => useMessageDraft('s1', setChatInputValue, setDraft, getDraft, clearDraft));
    expect(setChatInputValue).toHaveBeenCalledWith('hello');
  });

  it('does not clobber the input on first mount when there is no saved draft', () => {
    const { setChatInputValue, setDraft, getDraft, clearDraft } = setup();
    renderHook(() => useMessageDraft('s1', setChatInputValue, setDraft, getDraft, clearDraft));
    expect(setChatInputValue).not.toHaveBeenCalled();
  });

  it('restores the new-notebook draft on first mount when there is no session id', () => {
    const { setChatInputValue, setDraft, getDraft, clearDraft } = setup({
      [NEW_NOTEBOOK_DRAFT_KEY]: 'unsent text',
    });
    renderHook(() => useMessageDraft(null, setChatInputValue, setDraft, getDraft, clearDraft));
    expect(setChatInputValue).toHaveBeenCalledWith('unsent text');
  });

  it('saves the outgoing draft and restores the incoming one on a session switch', () => {
    const { store, setChatInputValue, setDraft, getDraft, clearDraft } = setup({ s2: 'draft two' });
    h.chatInputValue = 'draft one';
    const { rerender } = renderHook(
      ({ id }) => useMessageDraft(id, setChatInputValue, setDraft, getDraft, clearDraft),
      { initialProps: { id: 's1' as string | null } }
    );
    rerender({ id: 's2' });
    expect(store.s1).toBe('draft one');
    expect(setChatInputValue).toHaveBeenLastCalledWith('draft two');
  });

  it('drops the new-notebook draft and restores the target when a null session resolves to an id', () => {
    const { store, setChatInputValue, setDraft, getDraft, clearDraft } = setup({
      [NEW_NOTEBOOK_DRAFT_KEY]: 'stale',
    });
    const { rerender } = renderHook(
      ({ id }) => useMessageDraft(id, setChatInputValue, setDraft, getDraft, clearDraft),
      { initialProps: { id: null as string | null } }
    );
    rerender({ id: 's9' });
    expect(store[NEW_NOTEBOOK_DRAFT_KEY]).toBeUndefined();
    expect(setChatInputValue).toHaveBeenLastCalledWith('');
  });
});

// A notebook opened by URL or reload: SessionContainer already names the notebook (the route id,
// passed as openingSessionId) while the sessions context is still null until changeSession resolves.
describe('useMessageDraft - a notebook still opening', () => {
  beforeEach(() => {
    h.chatInputValue = '';
  });

  type Props = { contextId: string | null; openingId?: string };
  const mount = (deps: ReturnType<typeof setup>, initialProps: Props) =>
    renderHook(
      ({ contextId, openingId }: Props) =>
        useMessageDraft(contextId, deps.setChatInputValue, deps.setDraft, deps.getDraft, deps.clearDraft, openingId),
      { initialProps }
    );

  it('keeps text typed while the notebook loads when the context adopts it', () => {
    const deps = setup();
    const { rerender } = mount(deps, { contextId: null, openingId: 'nb-1' });
    h.chatInputValue = 'typed while loading';

    rerender({ contextId: 'nb-1', openingId: 'nb-1' });

    expect(deps.setChatInputValue).not.toHaveBeenCalled();
    expect(h.chatInputValue).toBe('typed while loading');
  });

  it("restores the notebook's own draft while it loads and leaves the new-notebook draft alone", () => {
    const deps = setup({ 'nb-1': 'saved for nb-1', [NEW_NOTEBOOK_DRAFT_KEY]: 'new notebook text' });
    const { rerender } = mount(deps, { contextId: null, openingId: 'nb-1' });
    expect(deps.setChatInputValue).toHaveBeenCalledTimes(1);
    expect(deps.setChatInputValue).toHaveBeenCalledWith('saved for nb-1');

    rerender({ contextId: 'nb-1', openingId: 'nb-1' });

    expect(deps.setChatInputValue).toHaveBeenCalledTimes(1);
    expect(deps.store[NEW_NOTEBOOK_DRAFT_KEY]).toBe('new notebook text');
  });

  it('switches drafts when the host moves to another notebook, and keeps text typed before the context follows', () => {
    const deps = setup({ 'nb-2': '' });
    h.chatInputValue = 'draft for nb-1';
    const { rerender } = mount(deps, { contextId: 'nb-1', openingId: 'nb-1' });

    rerender({ contextId: 'nb-1', openingId: 'nb-2' });
    expect(deps.store['nb-1']).toBe('draft for nb-1');
    expect(deps.setChatInputValue).toHaveBeenLastCalledWith('');

    h.chatInputValue = 'typed for nb-2';
    rerender({ contextId: 'nb-2', openingId: 'nb-2' });
    expect(deps.setChatInputValue).toHaveBeenCalledTimes(1);
    expect(h.chatInputValue).toBe('typed for nb-2');
  });

  it('drafts under the context session when the host names none (a new notebook)', () => {
    const deps = setup({ [NEW_NOTEBOOK_DRAFT_KEY]: 'unsent text' });
    mount(deps, { contextId: null });
    expect(deps.setChatInputValue).toHaveBeenCalledWith('unsent text');
  });
});

describe('composerDraftSessionId', () => {
  it.each([
    [null, undefined, null],
    [null, 'nb-1', 'nb-1'],
    ['nb-1', 'nb-1', 'nb-1'],
    ['nb-1', 'nb-2', 'nb-2'],
    ['nb-1', undefined, 'nb-1'],
  ] as const)('context %s, opening %s -> %s', (contextId, openingId, expected) => {
    expect(composerDraftSessionId(contextId, openingId)).toBe(expected);
  });
});
