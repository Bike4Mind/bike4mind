// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CssVarsProvider } from '@mui/joy/styles';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from './Composer';
import { composerDrafts } from './composerDrafts';
import type { AttachmentDraft } from './useAttachments';

vi.mock('./platform', () => ({ isMac: true, isWindows: false }));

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
window.getComputedStyle = ((element: Element) => (element as HTMLElement).style) as typeof getComputedStyle;
Element.prototype.scrollIntoView ??= () => {};
Blob.prototype.arrayBuffer ??= function (this: Blob) {
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(this);
  });
};

const draft: AttachmentDraft = {
  attachments: [],
  busy: false,
  rejected: [],
  uploads: [],
  failed: [],
  cancel: () => undefined,
  retry: async () => undefined,
  dismissFailed: () => undefined,
  dismissRejected: () => {},
  add: async () => {},
  pick: async () => {},
  attachImage: async () => {},
  attachFilePath: async () => {},
  remove: () => {},
  clear: () => {},
  restore: () => {},
};

const recorders: FakeRecorder[] = [];
class FakeRecorder {
  static isTypeSupported = () => true;
  state: 'inactive' | 'recording' = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(readonly stream: MediaStream) {
    recorders.push(this);
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])]) });
    this.onstop?.();
  }
}

const bridge = {
  auth: { signIn: vi.fn() },
  dictation: { requestAccess: vi.fn(), openSettings: vi.fn(), transcribe: vi.fn() },
};
const stopTrack = vi.fn();
const getUserMedia = vi.fn();

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeEach(() => {
  composerDrafts.state.setState({ drafts: {}, hydrated: true });
  recorders.length = 0;
  vi.clearAllMocks();
  bridge.dictation.requestAccess.mockResolvedValue('granted');
  bridge.dictation.transcribe.mockResolvedValue({ ok: true, text: 'hello world' });
  getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
  (window as unknown as { b4m: unknown }).b4m = bridge;
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function tree(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  return (
    <CssVarsProvider>
      <Composer
        sessionId="s1"
        disabled={false}
        streaming={false}
        attachments={draft}
        onSend={() => {}}
        onStop={() => {}}
        dictation={{ signedIn: true }}
        {...props}
      />
    </CssVarsProvider>
  );
}

function mount(props: Partial<Parameters<typeof Composer>[0]> = {}): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(tree(props)));
}

function rerender(props: Partial<Parameters<typeof Composer>[0]> = {}): void {
  act(() => root?.render(tree(props)));
}

const byId = (id: string) => host?.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const input = () => byId('chat-composer-input') as HTMLTextAreaElement;

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function type(text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input(), text);
    input().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function startRecording(): Promise<void> {
  act(() => byId('dictation-mic-btn')?.click());
  await flush();
}

async function finishRecording(): Promise<void> {
  act(() => byId('dictation-insert-btn')?.click());
  await flush();
}

describe('the composer mic', () => {
  it('is left out where the host offers no dictation', () => {
    mount({ dictation: undefined });
    expect(byId('dictation-mic-btn')).toBeNull();
  });

  it('is labelled Dictate and sits in the footer row', () => {
    mount();
    expect(byId('dictation-mic-btn')?.getAttribute('aria-label')).toBe('Dictate');
  });

  it('routes a signed-out click to sign-in and records nothing', async () => {
    mount({ dictation: { signedIn: false } });
    expect(byId('dictation-mic-btn')?.getAttribute('aria-label')).toBe('Sign in to dictate');
    await startRecording();
    expect(bridge.auth.signIn).toHaveBeenCalledTimes(1);
    expect(bridge.dictation.requestAccess).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('is disabled with its own label while offline', () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    mount();
    const mic = byId('dictation-mic-btn') as HTMLButtonElement;
    expect(mic.disabled).toBe(true);
    expect(mic.getAttribute('aria-label')).toBe('Dictation needs an internet connection');
    online.mockRestore();
  });

  it('is disabled with the composer', () => {
    mount({ disabled: true });
    expect((byId('dictation-mic-btn') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('recording', () => {
  it('replaces the mic with a pill, focuses insert, and holds Send and "+"', async () => {
    const send = vi.fn();
    mount({ onSend: send });
    type('draft');
    await startRecording();

    expect(byId('dictation-mic-btn')).toBeNull();
    expect(byId('dictation-recording-pill')?.getAttribute('aria-label')).toBe('Recording, 0:00');
    expect(document.activeElement).toBe(byId('dictation-insert-btn'));
    expect(input().value).toBe('draft');
    const sendButton = byId('chat-send-btn') as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    expect(sendButton.getAttribute('aria-label')).toBe('Finish dictating first');
    expect((byId('composer-attach-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
  });

  it('inserts the transcript at the caret, never sends it, and returns focus to the draft', async () => {
    const send = vi.fn();
    mount({ onSend: send });
    type('Hello there');
    input().setSelectionRange(5, 5);
    await startRecording();
    await finishRecording();

    expect(bridge.dictation.transcribe).toHaveBeenCalledTimes(1);
    const { audio } = bridge.dictation.transcribe.mock.calls[0][0] as { audio: Uint8Array };
    expect([...audio]).toEqual([1, 2, 3]);
    expect(input().value).toBe('Hello hello world there');
    expect(send).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());
    expect(byId('dictation-mic-btn')).not.toBeNull();
    expect(stopTrack).toHaveBeenCalled();
  });

  it('shows the transcribing pill, with Send still held, until the transcript arrives', async () => {
    let resolve: (value: unknown) => void = () => {};
    bridge.dictation.transcribe.mockReturnValue(new Promise(done => (resolve = done)));
    mount();
    await startRecording();
    await finishRecording();

    expect(byId('dictation-transcribing-pill')?.textContent).toBe('Transcribing...');
    expect((byId('chat-send-btn') as HTMLButtonElement).disabled).toBe(true);
    resolve({ ok: true, text: 'done' });
    await flush();
    expect(input().value).toBe('done');
  });

  it('cancels on Escape from the draft or from anywhere else, discarding the audio', async () => {
    const stop = vi.fn();
    mount({ onStop: stop, streaming: false });
    await startRecording();
    act(() => {
      byId('dictation-insert-btn')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(byId('dictation-mic-btn')).not.toBeNull();
    expect(bridge.dictation.transcribe).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());

    await startRecording();
    act(() => {
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flush();
    expect(byId('dictation-mic-btn')).not.toBeNull();
    expect(bridge.dictation.transcribe).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it('does not send on Mod+Enter while recording', async () => {
    const send = vi.fn();
    mount({ onSend: send });
    type('keep me');
    await startRecording();
    act(() => {
      input().dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: true, bubbles: true })
      );
    });
    expect(send).not.toHaveBeenCalled();
    expect(input().value).toBe('keep me');
  });

  it('keeps Stop reachable while a turn runs', async () => {
    mount({ streaming: true });
    await startRecording();
    const button = byId('chat-send-btn') as HTMLButtonElement;
    expect(button.dataset.composerAction).toBe('stop');
    expect(button.disabled).toBe(false);
  });

  it('finishes by itself at 5:00 as if insert was pressed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    mount();
    await startRecording();
    act(() => vi.advanceTimersByTime(269_000));
    expect(byId('dictation-elapsed')?.textContent).toBe('4:29');
    act(() => vi.advanceTimersByTime(31_000));
    await act(async () => {});
    expect(bridge.dictation.transcribe).toHaveBeenCalledTimes(1);
  });

  it('abandons a recording when the conversation changes', async () => {
    mount();
    await startRecording();
    rerender({ sessionId: 's2' });
    await flush();
    expect(byId('dictation-mic-btn')).not.toBeNull();
    expect(bridge.dictation.transcribe).not.toHaveBeenCalled();
    expect(stopTrack).toHaveBeenCalled();
  });

  it('lets the next conversation dictate while an abandoned transcription is still in flight', async () => {
    bridge.dictation.transcribe.mockReturnValueOnce(new Promise(() => {}));
    mount();
    await startRecording();
    await finishRecording();
    rerender({ sessionId: 's2' });
    await flush();
    bridge.dictation.requestAccess.mockClear();
    await startRecording();
    expect(bridge.dictation.requestAccess).toHaveBeenCalledTimes(1);
    expect(byId('dictation-recording-pill')).not.toBeNull();
  });

  it('releases the microphone when the recorder refuses to start', async () => {
    vi.spyOn(FakeRecorder.prototype, 'start').mockImplementationOnce(() => {
      throw new DOMException('busy', 'InvalidStateError');
    });
    mount();
    await startRecording();
    expect(stopTrack).toHaveBeenCalled();
    expect(byId('composer-dictation-alert')?.textContent).toContain('No microphone found.');
    expect(byId('dictation-recording-pill')).toBeNull();
  });

  it('drops a transcript that arrives after the conversation changed', async () => {
    let resolve: (value: unknown) => void = () => {};
    bridge.dictation.transcribe.mockReturnValue(new Promise(done => (resolve = done)));
    mount();
    await startRecording();
    await finishRecording();
    rerender({ sessionId: 's2' });
    resolve({ ok: true, text: 'late' });
    await flush();
    expect(input().value).toBe('');
  });
});

describe('what goes wrong', () => {
  const alert = () => byId('composer-dictation-alert');

  it('says how to allow the microphone when the OS refuses, with a button to the settings page', async () => {
    bridge.dictation.requestAccess.mockResolvedValue('denied');
    mount();
    await startRecording();
    expect(alert()?.textContent).toContain('Allow it in System Settings > Privacy & Security > Microphone.');
    expect(byId('dictation-open-settings-btn')?.textContent).toBe('Open System Settings');
    expect(getUserMedia).not.toHaveBeenCalled();
    act(() => byId('dictation-open-settings-btn')?.click());
    expect(bridge.dictation.openSettings).toHaveBeenCalledTimes(1);
  });

  it('treats a refused capture as a permission problem and a missing device as no microphone', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    mount();
    await startRecording();
    expect(alert()?.textContent).toContain("can't use your microphone");

    getUserMedia.mockRejectedValueOnce(new DOMException('none', 'NotFoundError'));
    await startRecording();
    expect(alert()?.textContent).toContain('No microphone found.');
  });

  it('reports a recording with no speech in it', async () => {
    bridge.dictation.transcribe.mockResolvedValue({ ok: true, text: '  ' });
    mount();
    await startRecording();
    await finishRecording();
    expect(alert()?.textContent).toContain("Didn't catch anything. Try again.");
    expect(input().value).toBe('');
  });

  it('reports a failed transcription and an empty balance', async () => {
    bridge.dictation.transcribe.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    mount();
    await startRecording();
    await finishRecording();
    expect(alert()?.textContent).toContain("Couldn't transcribe that recording.");

    bridge.dictation.transcribe.mockResolvedValueOnce({ ok: false, reason: 'no-credits' });
    await startRecording();
    await finishRecording();
    expect(alert()?.textContent).toContain('Not enough credits to transcribe.');
  });

  it('clears on dismiss and on the next recording', async () => {
    bridge.dictation.transcribe.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    mount();
    await startRecording();
    await finishRecording();
    act(() => byId('dictation-alert-dismiss-btn')?.click());
    expect(alert()).toBeNull();

    bridge.dictation.transcribe.mockResolvedValueOnce({ ok: false, reason: 'failed' });
    await startRecording();
    await finishRecording();
    await startRecording();
    expect(alert()).toBeNull();
  });
});
