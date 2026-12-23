import { describe, expect, it } from 'vitest';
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
});
