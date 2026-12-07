import { describe, expect, it, vi } from 'vitest';
import { createInstantInterrupt } from './instantInterrupt';

function fakeConversation() {
  const played: number[][] = [];
  const posted: string[] = [];
  const output = {
    playAudio: vi.fn((chunk: ArrayBuffer) => {
      played.push([...new Uint8Array(chunk)]);
    }),
    interrupt: vi.fn(),
    worklet: { port: { postMessage: (message: { type: string }) => posted.push(message.type) } },
  };
  return { conversation: { output }, output, played, posted };
}

const base64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));

describe('createInstantInterrupt', () => {
  it('plays only the audio the SDK passes to onAudio, not what the socket hands playback directly', () => {
    const { conversation, output, played } = fakeConversation();
    const interrupt = createInstantInterrupt();
    expect(interrupt.install(conversation)).toBe(true);

    output.playAudio(new Uint8Array([9, 9]).buffer);
    interrupt.onAudio(base64([1, 2, 3]));

    expect(played).toEqual([[1, 2, 3]]);
  });

  it('empties the playback queue at once on an interruption, with no fade', () => {
    const { conversation, output, posted } = fakeConversation();
    const interrupt = createInstantInterrupt();
    interrupt.install(conversation);

    output.interrupt(2000);

    expect(posted).toEqual(['interrupt', 'clearInterrupted']);
  });

  it('plays nothing from onAudio before install, so the SDK does not play a chunk twice', () => {
    const { output } = fakeConversation();
    const interrupt = createInstantInterrupt();

    interrupt.onAudio(base64([1]));

    expect(output.playAudio).not.toHaveBeenCalled();
  });

  it('leaves a conversation without the expected output alone', () => {
    const interrupt = createInstantInterrupt();
    expect(interrupt.install({})).toBe(false);
    expect(interrupt.install({ output: { playAudio: () => {} } })).toBe(false);
    expect(interrupt.install(null)).toBe(false);
  });
});
