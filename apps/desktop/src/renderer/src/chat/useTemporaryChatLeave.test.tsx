// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopTheme } from '../theme';
import { TemporaryChatToast, TEMPORARY_CHAT_TOAST_MS } from './TemporaryChatToast';
import { useTemporaryChatLeave } from './useTemporaryChatLeave';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

window.matchMedia ??= ((query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})) as typeof window.matchMedia;

const leaveTemporarySession = vi.fn(async (_id: string) => true);
const undoTemporaryLeave = vi.fn(async (_id: string) => true);
const commitTemporaryDeletion = vi.fn(async (_id: string) => undefined);
const reopen = vi.fn();

function Harness({ activeId, temporary }: { activeId: string | null; temporary: boolean }) {
  const leave = useTemporaryChatLeave(activeId, temporary, reopen);
  return <TemporaryChatToast {...leave} />;
}

let root: Root;
let host: HTMLElement;

const show = (activeId: string | null, temporary: boolean) =>
  act(async () => {
    root.render(
      <CssVarsProvider theme={desktopTheme}>
        <Harness activeId={activeId} temporary={temporary} />
      </CssVarsProvider>
    );
  });
const undoButton = () => document.querySelector<HTMLButtonElement>('[data-testid="temporary-chat-undo-btn"]')!;
const elapse = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  leaveTemporarySession.mockClear();
  undoTemporaryLeave.mockClear();
  commitTemporaryDeletion.mockClear();
  reopen.mockClear();
  (window as unknown as { b4m: unknown }).b4m = {
    chat: { leaveTemporarySession, undoTemporaryLeave, commitTemporaryDeletion },
  };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

/** Opens a temporary chat, then moves to another conversation, which leaves it. */
async function leave(id = 't1') {
  await show(id, true);
  await show('other', false);
}

describe('useTemporaryChatLeave', () => {
  it('asks main to hide a temporary chat once it stops being the open one, and offers Undo', async () => {
    await leave();
    expect(leaveTemporarySession).toHaveBeenCalledExactlyOnceWith('t1');
    expect(document.body.textContent).toContain('Temporary chat deleted.');
    expect(commitTemporaryDeletion).not.toHaveBeenCalled();
  });

  it('does nothing when an ordinary chat is left, or when main says the chat is not temporary', async () => {
    await show('plain', false);
    await show('other', false);
    expect(leaveTemporarySession).not.toHaveBeenCalled();

    leaveTemporarySession.mockResolvedValueOnce(false);
    await leave('t2');
    expect(document.body.textContent).not.toContain('Temporary chat deleted.');
  });

  it('deletes the chat when the toast times out', async () => {
    await leave();
    await elapse(TEMPORARY_CHAT_TOAST_MS - 100);
    expect(commitTemporaryDeletion).not.toHaveBeenCalled();
    await elapse(200);
    expect(commitTemporaryDeletion).toHaveBeenCalledExactlyOnceWith('t1');
  });

  it('holds the timer while Undo is hovered, and resumes it on leave', async () => {
    await leave();
    const undo = undoButton();
    await act(async () => undo.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    await elapse(TEMPORARY_CHAT_TOAST_MS * 3);
    expect(commitTemporaryDeletion).not.toHaveBeenCalled();

    await act(async () => undo.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })));
    await elapse(TEMPORARY_CHAT_TOAST_MS);
    expect(commitTemporaryDeletion).toHaveBeenCalledExactlyOnceWith('t1');
  });

  it('holds the timer while Undo has keyboard focus, and resumes it on blur', async () => {
    await leave();
    const undo = undoButton();
    await act(async () => undo.focus());
    await elapse(TEMPORARY_CHAT_TOAST_MS * 3);
    expect(commitTemporaryDeletion).not.toHaveBeenCalled();

    await act(async () => undo.blur());
    await elapse(TEMPORARY_CHAT_TOAST_MS);
    expect(commitTemporaryDeletion).toHaveBeenCalledExactlyOnceWith('t1');
  });

  it('deletes the chat at once when the toast is closed with Escape', async () => {
    await leave();
    await act(async () => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(commitTemporaryDeletion).toHaveBeenCalledExactlyOnceWith('t1');
  });

  it('Undo keeps the file, reopens the chat, and the timer then deletes nothing', async () => {
    await leave();
    await act(async () => undoButton().click());
    expect(undoTemporaryLeave).toHaveBeenCalledExactlyOnceWith('t1');
    expect(reopen).toHaveBeenCalledExactlyOnceWith('t1');

    await elapse(TEMPORARY_CHAT_TOAST_MS * 2);
    expect(commitTemporaryDeletion).not.toHaveBeenCalled();
  });

  it('does not reopen a chat that could no longer be kept', async () => {
    undoTemporaryLeave.mockResolvedValueOnce(false);
    await leave();
    await act(async () => undoButton().click());
    expect(reopen).not.toHaveBeenCalled();
  });

  it('a second temporary chat left while the toast is open deletes the first at once', async () => {
    await show('a', true);
    await show('b', true);
    expect(leaveTemporarySession).toHaveBeenCalledExactlyOnceWith('a');
    expect(commitTemporaryDeletion).not.toHaveBeenCalled();

    await show('c', false);
    expect(leaveTemporarySession).toHaveBeenLastCalledWith('b');
    expect(commitTemporaryDeletion).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('gives a second toast its own full timer instead of what the first had left', async () => {
    await leave('a');
    await elapse(TEMPORARY_CHAT_TOAST_MS - 1000);
    await show('b', true);
    await show('other', false);
    expect(commitTemporaryDeletion).toHaveBeenCalledExactlyOnceWith('a');

    await elapse(TEMPORARY_CHAT_TOAST_MS - 1000);
    expect(commitTemporaryDeletion).toHaveBeenCalledTimes(1);
    await elapse(1000);
    expect(commitTemporaryDeletion).toHaveBeenLastCalledWith('b');
  });

  it('a restored chat is left again like any other', async () => {
    await leave();
    await act(async () => undoButton().click());
    await show('t1', true);
    await show('other', false);
    expect(leaveTemporarySession).toHaveBeenCalledTimes(2);
  });

  it('deletes the chat when the window closes with the toast open', async () => {
    await leave();
    await act(async () => void window.dispatchEvent(new Event('pagehide')));
    expect(commitTemporaryDeletion).toHaveBeenCalledExactlyOnceWith('t1');
  });
});
