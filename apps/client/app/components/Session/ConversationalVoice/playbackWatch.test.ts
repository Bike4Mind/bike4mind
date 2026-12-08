import { describe, expect, it, vi } from 'vitest';
import { watchPlayback } from './playbackWatch';

function fakeConversation() {
  let listener: ((event: { data: unknown }) => void) | null = null;
  const conversation = {
    output: {
      addListener: (fn: (event: { data: unknown }) => void) => {
        listener = fn;
      },
    },
  };
  const emit = (data: unknown) => listener?.({ data });
  return { conversation, emit };
}

describe('watchPlayback', () => {
  it("reports the SDK's playback worklet starting and running dry", () => {
    const { conversation, emit } = fakeConversation();
    const onChange = vi.fn();

    expect(watchPlayback(conversation, onChange)).toBe(true);
    emit({ type: 'process', finished: false });
    emit({ type: 'process', finished: true });
    emit({ type: 'buffer' });

    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });

  it('leaves a conversation without that output alone', () => {
    expect(watchPlayback({ output: {} }, vi.fn())).toBe(false);
    expect(watchPlayback(null, vi.fn())).toBe(false);
  });
});
