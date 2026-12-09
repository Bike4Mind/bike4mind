import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface SessionCallbacks {
  conversationToken: string;
  connectionType: string;
  onConnect: (props: { conversationId: string }) => void;
  onDisconnect: (details: { reason: 'user' | 'agent' | 'error'; message?: string }) => void;
  onModeChange: (props: { mode: 'speaking' | 'listening' }) => void;
}

const h = vi.hoisted(() => ({
  post: vi.fn(),
  startSession: vi.fn(),
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post } }));
vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession: h.startSession } }));

const SESSIONS = '/api/voice/realtime/sessions';
const endUrl = (id: string) => `/api/voice/v2/sessions/${id}/end`;
const activityUrl = (id: string) => `/api/voice/v2/sessions/${id}/activity`;

const makeHandle = () => ({
  endSession: vi.fn().mockResolvedValue(undefined),
  setMicMuted: vi.fn(),
  getInputVolume: () => 0.4,
  getOutputVolume: () => 0.8,
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

const postsTo = (url: string) => h.post.mock.calls.filter(call => call[0] === url);
const callbacks = () => h.startSession.mock.calls.at(-1)![0] as SessionCallbacks;

describe('useRealtimeVoiceStore', () => {
  let store: typeof import('./useRealtimeVoice').useRealtimeVoiceStore;
  let getVolume: typeof import('./useRealtimeVoice').getRealtimeCallVolume;
  let handle: ReturnType<typeof makeHandle>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    handle = makeHandle();
    h.startSession.mockResolvedValue(handle);
    h.post.mockImplementation(async (url: string, body?: { sessionId?: string }) =>
      url === SESSIONS
        ? { data: { sessionId: body?.sessionId ?? 'made-1', isNewSession: !body?.sessionId, conversationToken: 'tok' } }
        : { data: {} }
    );
    const mod = await import('./useRealtimeVoice');
    store = mod.useRealtimeVoiceStore;
    getVolume = mod.getRealtimeCallVolume;
  });

  afterEach(() => vi.useRealTimers());

  it('opens the screen, reserves on the notebook and connects over WebRTC with the minted token', async () => {
    const starting = store.getState().start('nb-1');
    expect(store.getState()).toMatchObject({ open: true, phase: 'connecting' });
    await starting;

    expect(h.post).toHaveBeenCalledWith(SESSIONS, { sessionId: 'nb-1' });
    expect(callbacks()).toMatchObject({ conversationToken: 'tok', connectionType: 'webrtc' });

    callbacks().onConnect({ conversationId: 'conv-1' });
    expect(store.getState().phase).toBe('connected');
    expect(postsTo(activityUrl('nb-1'))).toHaveLength(1);

    callbacks().onModeChange({ mode: 'speaking' });
    expect(store.getState().mode).toBe('speaking');
    expect(getVolume('output')).toBe(0.8);
    expect(getVolume('input')).toBe(0.4);
  });

  it('hangs up, settles the hold and closes the screen on end', async () => {
    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-1' });

    store.getState().end();
    await flush();

    expect(handle.endSession).toHaveBeenCalledTimes(1);
    expect(postsTo(endUrl('nb-1'))).toHaveLength(1);
    expect(store.getState()).toMatchObject({ open: false, phase: 'idle' });
    expect(getVolume('input')).toBe(0);
  });

  it('settles the hold but opens no connection when ended while the start request is out', async () => {
    let release!: (value: unknown) => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => (release = resolve)));

    const starting = store.getState().start('nb-1');
    await flush();
    store.getState().end();
    release({ data: { sessionId: 'nb-1', isNewSession: false, conversationToken: 'tok' } });
    await starting;
    await flush();

    expect(h.startSession).not.toHaveBeenCalled();
    expect(postsTo(endUrl('nb-1'))).toHaveLength(1);
    expect(store.getState().open).toBe(false);
  });

  it('closes the connection that lands after an end issued while connecting', async () => {
    let connect!: (value: unknown) => void;
    h.startSession.mockImplementationOnce(() => new Promise(resolve => (connect = resolve)));

    const starting = store.getState().start('nb-1');
    await flush();
    store.getState().end();
    connect(handle);
    await starting;
    await flush();

    expect(handle.endSession).toHaveBeenCalledTimes(1);
    expect(postsTo(endUrl('nb-1'))).toHaveLength(1);
    expect(store.getState()).toMatchObject({ open: false, phase: 'idle' });
  });

  it("keeps the screen up with the server's reason when the call cannot start", async () => {
    h.post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 422, data: { error: 'Out of Credits!' } } });

    await store.getState().start('nb-1');

    expect(store.getState()).toMatchObject({ open: true, phase: 'error', errorMessage: 'Out of Credits!' });
    expect(h.startSession).not.toHaveBeenCalled();
    expect(postsTo(endUrl('nb-1'))).toHaveLength(0);
  });

  it('settles the hold and names the microphone when the browser refuses it', async () => {
    h.startSession.mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));

    await store.getState().start('nb-1');
    await flush();

    expect(store.getState()).toMatchObject({ open: true, phase: 'error' });
    expect(store.getState().errorMessage).toContain('Microphone access denied');
    expect(postsTo(endUrl('nb-1'))).toHaveLength(1);
  });

  it('closes the screen when the agent ends the call and shows an error when the call drops', async () => {
    vi.useFakeTimers();
    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-1' });
    await vi.advanceTimersByTimeAsync(3000);
    callbacks().onDisconnect({ reason: 'agent' });
    await flush();
    expect(store.getState()).toMatchObject({ open: false, phase: 'idle' });
    expect(postsTo(endUrl('nb-1'))).toHaveLength(1);

    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-2' });
    callbacks().onDisconnect({ reason: 'error', message: 'ice failed' });
    await flush();
    expect(store.getState()).toMatchObject({ open: true, phase: 'error', errorMessage: 'The call was disconnected.' });
    expect(postsTo(endUrl('nb-1'))).toHaveLength(2);
  });

  it('shows an error when the call is dropped right after connecting', async () => {
    vi.useFakeTimers();
    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-1' });
    await vi.advanceTimersByTimeAsync(2999);
    callbacks().onDisconnect({ reason: 'agent' });
    await flush();

    expect(store.getState()).toMatchObject({ open: true, phase: 'error', errorMessage: 'The call was disconnected.' });
    expect(postsTo(endUrl('nb-1'))).toHaveLength(1);
  });

  it('ignores callbacks of a call that has been ended', async () => {
    await store.getState().start('nb-1');
    const stale = callbacks();
    store.getState().end();

    stale.onConnect({ conversationId: 'conv-1' });
    stale.onModeChange({ mode: 'speaking' });
    stale.onDisconnect({ reason: 'error', message: 'late' });

    expect(store.getState()).toMatchObject({ open: false, phase: 'idle', mode: null });
    expect(postsTo(activityUrl('nb-1'))).toHaveLength(0);
  });

  it('beats every 30 seconds and ends the call when the hold runs out', async () => {
    vi.useFakeTimers();
    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-1' });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(postsTo(activityUrl('nb-1'))).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(240_000);
    expect(handle.endSession).toHaveBeenCalledTimes(1);
    expect(store.getState()).toMatchObject({ open: false, phase: 'idle' });

    const beats = postsTo(activityUrl('nb-1')).length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postsTo(activityUrl('nb-1'))).toHaveLength(beats);
  });

  it('reuses the notebook the server made for calls started outside one', async () => {
    await store.getState().start();
    expect(h.post).toHaveBeenLastCalledWith(SESSIONS, { sessionId: undefined });
    store.getState().end();
    await flush();

    await store.getState().start();
    expect(h.post).toHaveBeenLastCalledWith(SESSIONS, { sessionId: 'made-1' });
  });

  it('waits for the previous hold to settle before reserving again', async () => {
    await store.getState().start('nb-1');
    let settleEnd!: (value: unknown) => void;
    h.post.mockImplementationOnce(() => new Promise(resolve => (settleEnd = resolve)));

    const restarting = store.getState().start('nb-1');
    await flush();
    expect(postsTo(SESSIONS)).toHaveLength(1);

    settleEnd({ data: {} });
    await restarting;
    expect(postsTo(SESSIONS)).toHaveLength(2);
  });

  it('mutes and unmutes the microphone of the live call only', async () => {
    store.getState().toggleMute();
    expect(store.getState().muted).toBe(false);

    await store.getState().start('nb-1');
    store.getState().toggleMute();
    expect(handle.setMicMuted).toHaveBeenLastCalledWith(true);
    expect(store.getState().muted).toBe(true);

    store.getState().toggleMute();
    expect(handle.setMicMuted).toHaveBeenLastCalledWith(false);
    expect(store.getState().muted).toBe(false);
  });
});
