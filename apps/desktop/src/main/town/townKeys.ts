import type { Input, WebContents } from 'electron';
import { IPC_CHANNELS } from '@shared/ipc';
import { TOWN_SCHEME, type TownChord } from '@shared/town';

type ChordInput = Pick<Input, 'type' | 'code' | 'key' | 'meta' | 'control' | 'alt' | 'shift' | 'isAutoRepeat'>;

/**
 * The shell chord a key press is, or null: a digit with one of the two modifiers that pick a place
 * or a session, or B for the sidebar. The renderer's own matchers (chat/rail/shortcuts.ts) decide
 * what it does; anything else stays with the page.
 */
export function shellChordOf(input: ChordInput, mac: boolean): TownChord | null {
  if (input.type !== 'keyDown' || input.shift || input.isAutoRepeat) return null;
  const { meta, control, alt } = input;
  if ([meta, control, alt].filter(Boolean).length !== 1) return null;
  const digit = /^Digit[1-9]$/.test(input.code) && (control || (mac ? meta : alt));
  const sidebar = (input.key === 'b' || input.key === 'B') && (meta || control);
  if (!digit && !sidebar) return null;
  return { code: input.code, key: input.key, metaKey: meta, ctrlKey: control, altKey: alt };
}

/** With the keyboard inside the town's frame the shell's window hears no keys, so main hands these over. */
export function attachTownKeys(contents: WebContents, mac = process.platform === 'darwin'): void {
  contents.on('before-input-event', (event, input) => {
    const chord = shellChordOf(input, mac);
    if (!chord || !contents.focusedFrame?.url.startsWith(`${TOWN_SCHEME}://`)) return;
    event.preventDefault();
    contents.send(IPC_CHANNELS.townChord, chord);
  });
}
