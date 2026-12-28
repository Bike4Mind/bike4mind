import { describe, expect, it, vi } from 'vitest';
import { isChatDispatch, isInProcessDispatch, markChatDispatch, markInProcessDispatch } from './dispatchMarker';

describe('dispatch markers', () => {
  it('keeps the MCP and chat marks independent, and marks only the object given', () => {
    const mcp = {};
    const chat = {};
    markInProcessDispatch(mcp);
    markChatDispatch(chat);

    expect([isInProcessDispatch(mcp), isChatDispatch(mcp)]).toEqual([true, false]);
    expect([isInProcessDispatch(chat), isChatDispatch(chat)]).toEqual([false, true]);
    expect([isInProcessDispatch({}), isChatDispatch({})]).toEqual([false, false]);
  });

  it('shares both marks with a second copy of the module, as in another bundle', async () => {
    const mcp = {};
    const chat = {};
    markInProcessDispatch(mcp);
    markChatDispatch(chat);

    vi.resetModules();
    const copy = await import('./dispatchMarker');

    expect(copy.isInProcessDispatch).not.toBe(isInProcessDispatch);
    expect([copy.isInProcessDispatch(mcp), copy.isChatDispatch(chat)]).toEqual([true, true]);
  });
});
