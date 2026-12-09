import { afterEach, describe, expect, it } from 'vitest';
import { useTemporaryChat } from './useTemporaryChat';

describe('useTemporaryChat', () => {
  afterEach(() => useTemporaryChat.getState().reset());

  it('starts off, turns on, and resets to off', () => {
    expect(useTemporaryChat.getState().enabled).toBe(false);
    useTemporaryChat.getState().setEnabled(true);
    expect(useTemporaryChat.getState().enabled).toBe(true);
    useTemporaryChat.getState().reset();
    expect(useTemporaryChat.getState().enabled).toBe(false);
  });
});
