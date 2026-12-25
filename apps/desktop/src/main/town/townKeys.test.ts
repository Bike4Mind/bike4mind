import { describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { attachTownKeys, shellChordOf } from './townKeys';

const press = (code: string, held: Partial<Record<'meta' | 'control' | 'alt' | 'shift', boolean>> = {}) => ({
  type: 'keyDown' as const,
  code,
  key: code.slice(-1).toLowerCase(),
  meta: false,
  control: false,
  alt: false,
  shift: false,
  isAutoRepeat: false,
  ...held,
});

describe('shellChordOf', () => {
  it('takes the place, session and sidebar chords of each platform', () => {
    expect(shellChordOf(press('Digit1', { meta: true }), true)).toMatchObject({ code: 'Digit1', metaKey: true });
    expect(shellChordOf(press('Digit1', { control: true }), true)).not.toBeNull();
    expect(shellChordOf(press('Digit1', { control: true }), false)).not.toBeNull();
    expect(shellChordOf(press('Digit1', { alt: true }), false)).not.toBeNull();
    expect(shellChordOf(press('KeyB', { meta: true }), true)).toMatchObject({ key: 'b' });
    expect(shellChordOf({ ...press('KeyN', { meta: true }), key: 'b' }, true)).toMatchObject({ key: 'b' });
  });

  it('leaves everything else to the page', () => {
    expect(shellChordOf(press('Digit1'), true)).toBeNull();
    expect(shellChordOf(press('Digit1', { alt: true }), true)).toBeNull();
    expect(shellChordOf(press('Digit1', { meta: true, shift: true }), true)).toBeNull();
    expect(shellChordOf(press('KeyC', { meta: true }), true)).toBeNull();
    expect(shellChordOf({ ...press('Digit1', { meta: true }), type: 'keyUp' }, true)).toBeNull();
  });
});

describe('attachTownKeys', () => {
  it('hands a chord over only while the town frame has the keyboard', () => {
    let listener: (event: { preventDefault(): void }, input: unknown) => void = () => undefined;
    const contents = {
      focusedFrame: { url: 'file:///app/index.html' } as { url: string } | null,
      on: (_name: string, handler: typeof listener) => (listener = handler),
      send: vi.fn(),
    };
    attachTownKeys(contents as unknown as WebContents, true);
    const event = { preventDefault: vi.fn() };
    for (const frame of [contents.focusedFrame, null, { url: 'b4m-town-other://app/' }]) {
      contents.focusedFrame = frame;
      listener(event, press('Digit1', { meta: true }));
    }
    expect(event.preventDefault).not.toHaveBeenCalled();
    contents.focusedFrame = { url: 'b4m-town://account.app/' };
    listener(event, press('KeyC', { meta: true }));
    expect(contents.send).not.toHaveBeenCalled();
    listener(event, press('Digit1', { meta: true }));
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(contents.send).toHaveBeenCalledWith('town:chord', expect.objectContaining({ code: 'Digit1' }));
  });
});
