import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DisconnectionDetails } from '@elevenlabs/client';

// Mocks
// Capture the callbacks passed to Conversation.startSession so the test can
// drive onConnect/onDisconnect like the real SDK would on a network event.
type StartSessionOptions = Parameters<typeof import('@elevenlabs/client').Conversation.startSession>[0];
let capturedOptions: StartSessionOptions | null = null;
const endSessionMock = vi.fn().mockResolvedValue(undefined);

const setMicMutedMock = vi.fn();
const sendUserMessageMock = vi.fn();
const inputLevel = 0;

const defaultStartSession = async (options: StartSessionOptions) => {
  capturedOptions = options;
  return {
    endSession: endSessionMock,
    setMicMuted: setMicMutedMock,
    sendUserMessage: sendUserMessageMock,
    getInputVolume: () => inputLevel,
    getId: () => 'conv-1',
  } as unknown as Awaited<ReturnType<typeof import('@elevenlabs/client').Conversation.startSession>>;
};
const startSessionMock = vi.fn(defaultStartSession);

vi.mock('@elevenlabs/client', () => ({
  Conversation: {
    startSession: (options: StartSessionOptions) => startSessionMock(options),
  },
}));

const apiPost = vi.fn();
vi.mock('@client/app/contexts/ApiContext', () => ({
  api: {
    post: (...args: unknown[]) => apiPost(...args),
  },
}));

const callCues = vi.hoisted(() => ({
  primeCallCues: vi.fn(),
  playReadyCue: vi.fn(),
  playEndCue: vi.fn(),
  releaseCallCues: vi.fn(),
}));
vi.mock('./callCues', () => callCues);

// A fresh module per test: the hook keeps its /end chain and call state at module level, so a link
// left hanging by one test must not stall the next.
let useConversationalVoiceStore: typeof import('./useConversationalVoice').useConversationalVoiceStore;
beforeEach(async () => {
  vi.resetModules();
  ({ useConversationalVoiceStore } = await import('./useConversationalVoice'));
});

const stopTrack = vi.fn();
const getUserMedia = vi.fn();
const micStream = () => ({ getTracks: () => [{ stop: stopTrack }] });
Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });

const BOOTSTRAP = {
  session: { id: 's1', name: 'Voice' },
  reasoningModelId: 'model-x',
  clientBootstrap: {
    transport: 'elevenlabs-conversational',
    signedUrl: 'wss://example/signed',
    agentId: 'agent-1',
    sessionToken: 'tok-1',
  },
};

// Helper: invoke the SDK callbacks the store registered on the most recent
// startSession call.
const onConnect = () => capturedOptions?.onConnect?.({ conversationId: 'conv-1' });
const onDisconnect = (details: DisconnectionDetails) => capturedOptions?.onDisconnect?.(details);

describe('useConversationalVoice — auto-reconnect', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    capturedOptions = null;
    startSessionMock.mockClear();
    endSessionMock.mockClear();
    stopTrack.mockClear();
    getUserMedia.mockReset();
    getUserMedia.mockResolvedValue(micStream());
    apiPost.mockReset();
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/voice/v2/sessions') return Promise.resolve({ data: BOOTSTRAP });
      return Promise.resolve({ data: {} }); // /sessions/:id/end
    });
  });

  afterEach(async () => {
    // Clean module-level singletons between tests.
    await useConversationalVoiceStore.getState().end();
    vi.useRealTimers();
  });

  const endCalls = () => apiPost.mock.calls.filter(([url]) => String(url).endsWith('/end'));

  it('reconnects on an abnormal disconnect without reconciling credits mid-flight', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    expect(useConversationalVoiceStore.getState().phase).toBe('connected');
    expect(startSessionMock).toHaveBeenCalledTimes(1);

    // Network drop (the SDK reports reason 'error').
    onDisconnect({ reason: 'error', message: 'socket closed', context: new Event('close') });
    expect(useConversationalVoiceStore.getState().phase).toBe('reconnecting');

    // Backoff elapses -> a fresh connection is established on the same session.
    await vi.advanceTimersByTimeAsync(1000);
    expect(startSessionMock).toHaveBeenCalledTimes(2);
    // Credits must NOT be reconciled during a reconnect (that would end the hold).
    expect(endCalls()).toHaveLength(0);
    // The re-bootstrap must flag itself as a reconnect so the server reuses the
    // existing credit hold instead of charging a second full reservation.
    const bootstrapCalls = apiPost.mock.calls.filter(([url]) => url === '/api/voice/v2/sessions');
    expect(bootstrapCalls).toHaveLength(2);
    expect(bootstrapCalls[0][1]).toMatchObject({ isReconnect: false });
    expect(bootstrapCalls[1][1]).toMatchObject({ isReconnect: true });

    onConnect();
    expect(useConversationalVoiceStore.getState().phase).toBe('connected');
  });

  it('does not reconnect when the user ends the call', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();

    await useConversationalVoiceStore.getState().end();
    expect(useConversationalVoiceStore.getState().phase).toBe('ended');

    // A late user-reason disconnect must be ignored (superseded), and no timer
    // should re-establish anything.
    onDisconnect({ reason: 'user', context: new CloseEvent('close') });
    await vi.advanceTimersByTimeAsync(5000);
    expect(startSessionMock).toHaveBeenCalledTimes(1);
  });

  it('gives up and ends after exhausting reconnect attempts', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();

    const drop = () => onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });

    // Three reconnect attempts: each re-establishes but immediately drops again.
    for (let i = 0; i < 3; i++) {
      drop();
      expect(useConversationalVoiceStore.getState().phase).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(4000);
    }

    // Budget exhausted - the next drop ends the call and reconciles credits.
    drop();
    expect(useConversationalVoiceStore.getState().phase).toBe('ended');
    // /end is queued behind any earlier settles, so it goes out a microtask later.
    await vi.advanceTimersByTimeAsync(0);
    expect(endCalls()).toHaveLength(1);
  });

  it('sends /end and lets a new call start when the transport close never settles', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    endSessionMock.mockReturnValueOnce(new Promise(() => {}));

    void useConversationalVoiceStore.getState().end();
    await vi.advanceTimersByTimeAsync(4999);
    expect(endCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(endCalls()).toHaveLength(1);

    void useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(apiPost.mock.calls.filter(([url]) => url === '/api/voice/v2/sessions')).toHaveLength(2);
  });

  it('lets a new call start when an earlier /end never answers', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/voice/v2/sessions') return Promise.resolve({ data: BOOTSTRAP });
      return endCalls().length === 1 ? new Promise(() => {}) : Promise.resolve({ data: {} });
    });
    onDisconnect({ reason: 'agent', context: new CloseEvent('close') });

    void useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(4999);
    expect(apiPost.mock.calls.filter(([url]) => url === '/api/voice/v2/sessions')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(apiPost.mock.calls.filter(([url]) => url === '/api/voice/v2/sessions')).toHaveLength(2);
  });

  it('holds a new call until the /end of a call that ran out of reconnects has answered', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    let bootstrapsFail = true;
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/voice/v2/sessions')
        return bootstrapsFail ? Promise.reject(new Error('network down')) : Promise.resolve({ data: BOOTSTRAP });
      return endCalls().length === 1 ? new Promise(() => {}) : Promise.resolve({ data: {} });
    });
    const bootstrapCalls = () => apiPost.mock.calls.filter(([url]) => url === '/api/voice/v2/sessions');
    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    expect(useConversationalVoiceStore.getState().phase).toBe('error');
    expect(endCalls()).toHaveLength(1);
    bootstrapsFail = false;
    void useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    await vi.advanceTimersByTimeAsync(4999);
    expect(bootstrapCalls()).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(bootstrapCalls()).toHaveLength(5);
  });

  it('settles the hold when every reconnect bootstrap fails', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions' ? Promise.reject(new Error('offline')) : Promise.resolve({ data: {} })
    );

    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);

    expect(useConversationalVoiceStore.getState().phase).toBe('error');
    expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
  });

  it('settles the hold when every reconnect transport fails to open', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    startSessionMock.mockRejectedValue(new Error('websocket refused'));

    try {
      onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
      await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);

      expect(useConversationalVoiceStore.getState().phase).toBe('error');
      expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
    } finally {
      startSessionMock.mockImplementation(async (options: StartSessionOptions) => {
        capturedOptions = options;
        return { endSession: endSessionMock } as unknown as Awaited<
          ReturnType<typeof import('@elevenlabs/client').Conversation.startSession>
        >;
      });
    }
  });

  const activityCalls = () => apiPost.mock.calls.filter(([url]) => String(url).endsWith('/activity'));

  it('reports the call connected, beats while it stays up, and stops once it ends', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    expect(activityCalls()).toHaveLength(0);

    onConnect();
    expect(activityCalls()).toEqual([
      [
        '/api/voice/v2/sessions/s1/activity',
        { sessionToken: 'tok-1', metrics: expect.objectContaining({ turns: 0, connectMs: expect.any(Number) }) },
      ],
    ]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(activityCalls()).toHaveLength(3);

    await useConversationalVoiceStore.getState().end();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(activityCalls()).toHaveLength(3);
  });

  // A conversation whose private output both playback watching and instant interrupt can use.
  const startWithOutput = (patchable: boolean) => {
    const listeners: Array<(event: { data: unknown }) => void> = [];
    startSessionMock.mockImplementationOnce(async options =>
      Object.assign(await defaultStartSession(options), {
        output: {
          addListener: (listener: (event: { data: unknown }) => void) => listeners.push(listener),
          ...(patchable ? { playAudio: vi.fn(), interrupt: vi.fn(), worklet: { port: { postMessage: vi.fn() } } } : {}),
        },
      })
    );
    return (finished: boolean) => listeners.forEach(listener => listener({ data: { type: 'process', finished } }));
  };

  const speakThenInterrupt = async (playbackFinished: (finished: boolean) => void) => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    capturedOptions?.onVadScore?.({ vadScore: 0.9 });
    capturedOptions?.onMessage?.({ message: 'What time is it?', source: 'user', role: 'user', event_id: 1 });
    capturedOptions?.onModeChange?.({ mode: 'speaking' });
    playbackFinished(false);
    capturedOptions?.onInterruption?.({ event_id: 2 });
    playbackFinished(true);
    await useConversationalVoiceStore.getState().end();
    return activityCalls().at(-1)?.[1];
  };

  it('reports the turn number, playback, interruption and speech source the call measured', async () => {
    const beat = await speakThenInterrupt(startWithOutput(true));

    expect(beat).toMatchObject({
      metrics: {
        speechSource: 'agent-vad',
        interruptions: 1,
        recentTurns: [{ userTurn: 1, conversationId: 'conv-1', playedAt: expect.any(Number) }],
      },
    });
  });

  it('times no interruption when instant interrupt could not take over playback', async () => {
    const beat = await speakThenInterrupt(startWithOutput(false));

    expect(beat).toMatchObject({ metrics: { interruptions: 0, recentTurns: [{ playedAt: expect.any(Number) }] } });
  });

  it('stops beating while a dropped call reconnects', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });

    // The reconnect re-establishes but never comes back up.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(activityCalls()).toHaveLength(1);
  });
});

describe('useConversationalVoice - credit hold on a failed start', () => {
  beforeEach(() => {
    startSessionMock.mockClear();
    stopTrack.mockClear();
    getUserMedia.mockReset();
    getUserMedia.mockResolvedValue(micStream());
    apiPost.mockReset();
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/voice/v2/sessions') return Promise.resolve({ data: BOOTSTRAP });
      return Promise.resolve({ data: {} });
    });
  });

  afterEach(async () => {
    await useConversationalVoiceStore.getState().end();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  });

  const sessionCalls = () => apiPost.mock.calls.filter(([url]) => url === '/api/voice/v2/sessions');
  const endCalls = () => apiPost.mock.calls.filter(([url]) => String(url).endsWith('/end'));

  it('never bootstraps (so never reserves credits) when no microphone is available', async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' }));

    await useConversationalVoiceStore.getState().start({});

    expect(sessionCalls()).toHaveLength(0);
    expect(startSessionMock).not.toHaveBeenCalled();
    const state = useConversationalVoiceStore.getState();
    expect(state.phase).toBe('error');
    expect(state.errorMessage).toMatch(/No microphone detected/);
  });

  it('never bootstraps when microphone permission is denied', async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));

    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });

    expect(sessionCalls()).toHaveLength(0);
    expect(useConversationalVoiceStore.getState().errorMessage).toMatch(/Microphone access denied/);
  });

  it('never bootstraps when the browser exposes no microphone API', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });

    await useConversationalVoiceStore.getState().start({});

    expect(sessionCalls()).toHaveLength(0);
    expect(useConversationalVoiceStore.getState().phase).toBe('error');
    expect(useConversationalVoiceStore.getState().errorMessage).toMatch(/https|does not support/);
  });

  it('releases the mic probe before bootstrapping', async () => {
    await useConversationalVoiceStore.getState().start({});

    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(stopTrack.mock.invocationCallOrder[0]).toBeLessThan(apiPost.mock.invocationCallOrder[0]);
    expect(sessionCalls()).toHaveLength(1);
  });

  it('does not reserve credits when ended during the microphone probe', async () => {
    let resolveMicrophone: (stream: ReturnType<typeof micStream>) => void = () => {
      throw new Error('Microphone probe was not started');
    };
    getUserMedia.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveMicrophone = resolve;
        })
    );

    const starting = useConversationalVoiceStore.getState().start({});
    await useConversationalVoiceStore.getState().end();
    resolveMicrophone(micStream());
    await starting;

    expect(stopTrack).toHaveBeenCalledOnce();
    expect(sessionCalls()).toHaveLength(0);
    expect(useConversationalVoiceStore.getState().phase).toBe('ended');
  });

  it('settles the hold when the transport fails to open on the first connect', async () => {
    startSessionMock.mockRejectedValueOnce(new Error('websocket refused'));

    await useConversationalVoiceStore.getState().start({});

    expect(useConversationalVoiceStore.getState().phase).toBe('error');
    expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
  });

  it('settles nothing when the first bootstrap itself fails', async () => {
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions' ? Promise.reject(new Error('503')) : Promise.resolve({ data: {} })
    );

    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });

    expect(useConversationalVoiceStore.getState().phase).toBe('error');
    expect(endCalls()).toHaveLength(0);
  });

  it('settles nothing when a concurrent call wins the bootstrap (409, server refunded the reserve)', async () => {
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions'
        ? Promise.reject(
            Object.assign(new Error('Request failed with status code 409'), {
              isAxiosError: true,
              response: { status: 409, data: { error: 'A voice call on this notebook is already starting' } },
            })
          )
        : Promise.resolve({ data: {} })
    );

    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });

    const state = useConversationalVoiceStore.getState();
    expect(state.phase).toBe('error');
    expect(state.errorMessage).toMatch(/409/);
    expect(endCalls()).toHaveLength(0);
    expect(startSessionMock).not.toHaveBeenCalled();
  });

  it('settles the bootstrapped session when the call is ended while /sessions is in flight', async () => {
    let resolveBootstrap: (value: { data: typeof BOOTSTRAP }) => void = () => {
      throw new Error('Bootstrap was not requested');
    };
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions'
        ? new Promise(resolve => {
            resolveBootstrap = resolve;
          })
        : Promise.resolve({ data: {} })
    );

    const starting = useConversationalVoiceStore.getState().start({});
    await vi.waitFor(() => expect(sessionCalls()).toHaveLength(1));
    await useConversationalVoiceStore.getState().end();
    expect(endCalls()).toHaveLength(0);

    resolveBootstrap({ data: BOOTSTRAP });
    await starting;

    expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
    expect(startSessionMock).not.toHaveBeenCalled();
  });

  it('leaves a superseded bootstrap to the server when a newer call has already started', async () => {
    const resolvers: ((value: { data: typeof BOOTSTRAP }) => void)[] = [];
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions'
        ? new Promise(resolve => {
            resolvers.push(resolve);
          })
        : Promise.resolve({ data: {} })
    );

    const first = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    await vi.waitFor(() => expect(sessionCalls()).toHaveLength(1));
    await useConversationalVoiceStore.getState().end();
    const second = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    await vi.waitFor(() => expect(sessionCalls()).toHaveLength(2));

    resolvers[0]({ data: BOOTSTRAP });
    await first;
    // /end is keyed by notebook, so settling here could hit the newer call's hold.
    expect(endCalls()).toHaveLength(0);

    resolvers[1]({ data: BOOTSTRAP });
    await second;
    expect(startSessionMock).toHaveBeenCalledOnce();
  });

  describe('when the newer same-notebook bootstrap loses the conditional write (409)', () => {
    const conflict = () =>
      Object.assign(new Error('Request failed with status code 409'), {
        isAxiosError: true,
        response: { status: 409, data: { error: 'Another voice call on this session started at the same time' } },
      });
    let pending: { resolve: (value: { data: typeof BOOTSTRAP }) => void; reject: (err: unknown) => void }[];

    beforeEach(() => {
      pending = [];
      apiPost.mockImplementation((url: string) =>
        url === '/api/voice/v2/sessions'
          ? new Promise((resolve, reject) => {
              pending.push({ resolve, reject });
            })
          : Promise.resolve({ data: {} })
      );
    });

    const endThenRestart = async () => {
      const first = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
      await vi.waitFor(() => expect(sessionCalls()).toHaveLength(1));
      await useConversationalVoiceStore.getState().end();
      const second = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
      await vi.waitFor(() => expect(sessionCalls()).toHaveLength(2));
      return { first, second };
    };

    it('settles the superseded hold when the newer bootstrap fails after it resolves', async () => {
      const { first, second } = await endThenRestart();

      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      expect(endCalls()).toHaveLength(0);

      pending[1].reject(conflict());
      await second;
      expect(useConversationalVoiceStore.getState().phase).toBe('error');
      expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
    });

    it('settles the superseded hold when the newer bootstrap fails before it resolves', async () => {
      const { first, second } = await endThenRestart();

      pending[1].reject(conflict());
      await second;
      expect(endCalls()).toHaveLength(0);

      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
    });

    it('settles the deferred hold when the newer call is ended before its bootstrap returns', async () => {
      const { first, second } = await endThenRestart();

      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      await useConversationalVoiceStore.getState().end();
      expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);

      pending[1].reject(conflict());
      await second;
      expect(endCalls()).toHaveLength(1);
    });

    it('leaves the notebook to the newer call when its bootstrap succeeds after the superseded one resolves', async () => {
      const { first, second } = await endThenRestart();

      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      pending[1].resolve({ data: BOOTSTRAP });
      await second;
      expect(endCalls()).toHaveLength(0);
    });

    it('settles the deferred hold when the newer start fails its microphone check', async () => {
      let rejectMic: (err: unknown) => void = () => {};
      const first = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
      await vi.waitFor(() => expect(sessionCalls()).toHaveLength(1));
      await useConversationalVoiceStore.getState().end();
      getUserMedia.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectMic = reject;
          })
      );
      const second = useConversationalVoiceStore.getState().start({ sessionId: 's1' });

      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      expect(endCalls()).toHaveLength(0);

      rejectMic(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
      await second;
      expect(sessionCalls()).toHaveLength(1);
      expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
    });

    it('holds a same-notebook restart until the deferred /end has landed', async () => {
      let resolveDeferredEnd: () => void = () => {
        throw new Error('Deferred /end was not sent');
      };
      apiPost.mockImplementation((url: string) => {
        if (url === '/api/voice/v2/sessions') {
          return new Promise((resolve, reject) => {
            pending.push({ resolve, reject });
          });
        }
        if (endCalls().length === 1) {
          return new Promise(resolve => {
            resolveDeferredEnd = () => resolve({ data: {} });
          });
        }
        return Promise.resolve({ data: {} });
      });
      const { first, second } = await endThenRestart();
      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      pending[1].reject(conflict());
      await second;
      await vi.waitFor(() => expect(endCalls()).toHaveLength(1));

      const third = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(sessionCalls()).toHaveLength(2);

      resolveDeferredEnd();
      await vi.waitFor(() => expect(sessionCalls()).toHaveLength(3));
      pending[2].resolve({ data: BOOTSTRAP });
      await third;
      expect(useConversationalVoiceStore.getState().phase).toBe('connecting');
    });

    it('does not let a failed /end block a later start', async () => {
      apiPost.mockImplementation((url: string) =>
        url === '/api/voice/v2/sessions'
          ? new Promise((resolve, reject) => {
              pending.push({ resolve, reject });
            })
          : Promise.reject(new Error('network down'))
      );
      const { first, second } = await endThenRestart();
      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      pending[1].reject(conflict());
      await second;
      await vi.waitFor(() => expect(endCalls()).toHaveLength(1));

      const third = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
      await vi.waitFor(() => expect(sessionCalls()).toHaveLength(3));
      pending[2].resolve({ data: BOOTSTRAP });
      await third;
      expect(useConversationalVoiceStore.getState().phase).toBe('connecting');
    });

    it('settles a stale bootstrap once the newer call on that notebook has ended on its own', async () => {
      const { first, second } = await endThenRestart();
      pending[1].resolve({ data: BOOTSTRAP });
      await second;
      onConnect();
      onDisconnect({ reason: 'agent', context: new CloseEvent('close') });
      await vi.waitFor(() => expect(endCalls()).toHaveLength(1));

      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      await vi.waitFor(() => expect(endCalls()).toHaveLength(2));
      expect(endCalls().map(([url]) => url)).toEqual([
        '/api/voice/v2/sessions/s1/end',
        '/api/voice/v2/sessions/s1/end',
      ]);
    });

    it('settles a stale bootstrap once the newer call on that notebook ran out of reconnects', async () => {
      const { first, second } = await endThenRestart();
      pending[1].resolve({ data: BOOTSTRAP });
      await second;
      onConnect();
      vi.useFakeTimers();
      try {
        onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
        for (let i = 2; i < 5; i++) {
          await vi.advanceTimersByTimeAsync(4000);
          pending[i].reject(new Error('network down'));
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(useConversationalVoiceStore.getState().phase).toBe('error');
        expect(endCalls()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      await vi.waitFor(() => expect(endCalls()).toHaveLength(2));
    });

    it('settles a stale bootstrap once the newer call on that notebook failed to connect', async () => {
      startSessionMock.mockRejectedValueOnce(new Error('websocket refused'));
      const { first, second } = await endThenRestart();
      pending[1].resolve({ data: BOOTSTRAP });
      await second;
      expect(useConversationalVoiceStore.getState().phase).toBe('error');
      await vi.waitFor(() => expect(endCalls()).toHaveLength(1));

      pending[0].resolve({ data: BOOTSTRAP });
      await first;
      await vi.waitFor(() => expect(endCalls()).toHaveLength(2));
    });
  });

  it('settles a superseded fresh-notebook bootstrap even when a newer call has started', async () => {
    const resolvers: ((value: { data: typeof BOOTSTRAP }) => void)[] = [];
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions'
        ? new Promise(resolve => {
            resolvers.push(resolve);
          })
        : Promise.resolve({ data: {} })
    );

    const first = useConversationalVoiceStore.getState().start({});
    await vi.waitFor(() => expect(sessionCalls()).toHaveLength(1));
    await useConversationalVoiceStore.getState().end();
    const second = useConversationalVoiceStore.getState().start({});
    await vi.waitFor(() => expect(sessionCalls()).toHaveLength(2));

    resolvers[0]({ data: BOOTSTRAP });
    await first;
    expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);

    resolvers[1]({ data: { ...BOOTSTRAP, session: { id: 's2', name: 'Voice' } } });
    await second;
  });

  it('still settles a superseded bootstrap when the newer start fails its mic check', async () => {
    let resolveBootstrap: (value: { data: typeof BOOTSTRAP }) => void = () => {
      throw new Error('Bootstrap was not requested');
    };
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions'
        ? new Promise(resolve => {
            resolveBootstrap = resolve;
          })
        : Promise.resolve({ data: {} })
    );

    const first = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    await vi.waitFor(() => expect(sessionCalls()).toHaveLength(1));
    await useConversationalVoiceStore.getState().end();
    getUserMedia.mockRejectedValue(Object.assign(new Error('nope'), { name: 'NotAllowedError' }));
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    expect(useConversationalVoiceStore.getState().phase).toBe('error');

    resolveBootstrap({ data: BOOTSTRAP });
    await first;
    expect(endCalls().map(([url]) => url)).toEqual(['/api/voice/v2/sessions/s1/end']);
  });

  it('clears a pending reconnect timer when the first transport connect fails', async () => {
    vi.useFakeTimers();
    try {
      startSessionMock.mockImplementationOnce(async options => {
        capturedOptions = options;
        options.onDisconnect?.({ reason: 'error', message: 'drop', context: new Event('close') });
        throw new Error('websocket refused');
      });

      await useConversationalVoiceStore.getState().start({});
      expect(useConversationalVoiceStore.getState().phase).toBe('error');
      await vi.advanceTimersByTimeAsync(5000);

      expect(sessionCalls()).toHaveLength(1);
      expect(endCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('useConversationalVoice - microphone permission preflight', () => {
  const query = vi.fn();

  beforeEach(() => {
    getUserMedia.mockReset();
    getUserMedia.mockResolvedValue(micStream());
    query.mockReset();
    apiPost.mockReset();
    apiPost.mockResolvedValue({ data: BOOTSTRAP });
  });

  afterEach(async () => {
    await useConversationalVoiceStore.getState().end();
    Object.defineProperty(navigator, 'permissions', { value: undefined, configurable: true });
  });

  const withPermissions = (impl: () => Promise<{ state: string }>) => {
    query.mockImplementation(impl);
    Object.defineProperty(navigator, 'permissions', { value: { query }, configurable: true });
  };
  const sessionCalls = () => apiPost.mock.calls.filter(([url]) => url === '/api/voice/v2/sessions');

  it('skips the getUserMedia probe when permission is already granted', async () => {
    withPermissions(async () => ({ state: 'granted' }));
    await useConversationalVoiceStore.getState().start({});
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(sessionCalls()).toHaveLength(1);
  });

  it('probes when the permission state is prompt', async () => {
    withPermissions(async () => ({ state: 'prompt' }));
    await useConversationalVoiceStore.getState().start({});
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(sessionCalls()).toHaveLength(1);
  });

  it('never bootstraps or probes when permission is denied', async () => {
    withPermissions(async () => ({ state: 'denied' }));
    await useConversationalVoiceStore.getState().start({});
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(sessionCalls()).toHaveLength(0);
    expect(useConversationalVoiceStore.getState().errorMessage).toMatch(/Microphone access denied/);
  });

  it('probes when the permissions query throws or the API is absent', async () => {
    withPermissions(() => Promise.reject(new TypeError('unsupported')));
    await useConversationalVoiceStore.getState().start({});
    expect(getUserMedia).toHaveBeenCalledOnce();
    await useConversationalVoiceStore.getState().end();

    getUserMedia.mockClear();
    Object.defineProperty(navigator, 'permissions', { value: undefined, configurable: true });
    await useConversationalVoiceStore.getState().start({});
    expect(getUserMedia).toHaveBeenCalledOnce();
  });
});

describe('useConversationalVoice - call controls', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    capturedOptions = null;
    startSessionMock.mockReset();
    startSessionMock.mockImplementation(defaultStartSession);
    endSessionMock.mockClear();
    setMicMutedMock.mockClear();
    sendUserMessageMock.mockClear();
    getUserMedia.mockReset();
    getUserMedia.mockResolvedValue(micStream());
    apiPost.mockReset();
    apiPost.mockImplementation((url: string) => {
      if (url === '/api/voice/v2/sessions') return Promise.resolve({ data: BOOTSTRAP });
      return Promise.resolve({ data: {} });
    });
  });

  afterEach(async () => {
    await useConversationalVoiceStore.getState().end();
    vi.useRealTimers();
  });

  const startAndConnect = async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
  };

  const exhaustReconnects = async () => {
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions' ? Promise.reject(new Error('network down')) : Promise.resolve({ data: {} })
    );
    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
  };

  it('setMuted mutes the live conversation and records it', async () => {
    await startAndConnect();
    useConversationalVoiceStore.getState().setMuted(true);
    expect(setMicMutedMock).toHaveBeenCalledWith(true);
    expect(useConversationalVoiceStore.getState().isMuted).toBe(true);
  });

  it('re-applies mute to the new conversation after an auto-reconnect', async () => {
    await startAndConnect();
    useConversationalVoiceStore.getState().setMuted(true);
    setMicMutedMock.mockClear();
    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    await vi.advanceTimersByTimeAsync(1000);
    onConnect();
    expect(setMicMutedMock).toHaveBeenCalledWith(true);
  });

  it('sendText sends trimmed text only while connected', async () => {
    expect(useConversationalVoiceStore.getState().sendText('hi')).toBe(false);
    await startAndConnect();
    expect(useConversationalVoiceStore.getState().sendText('   ')).toBe(false);
    expect(useConversationalVoiceStore.getState().sendText('  Also break out APAC ')).toBe(true);
    expect(sendUserMessageMock).toHaveBeenCalledWith('Also break out APAC');
  });

  it('connectedAt is set on first connect and survives a reconnect', async () => {
    vi.setSystemTime(1_000);
    await startAndConnect();
    expect(useConversationalVoiceStore.getState().connectedAt).toBe(1_000);
    vi.setSystemTime(5_000);
    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    await vi.advanceTimersByTimeAsync(1000);
    onConnect();
    expect(useConversationalVoiceStore.getState().connectedAt).toBe(1_000);
  });

  it('marks the call dropped, without an error toast, when reconnects run out', async () => {
    await startAndConnect();
    await exhaustReconnects();
    const s = useConversationalVoiceStore.getState();
    expect(s.dropped).toBe(true);
    expect(s.droppedSessionId).toBe('s1');
    expect(s.errorMessage).toBeNull();
  });

  it('marks the call dropped when the last reconnect attempt exhausts on a transport throw', async () => {
    await startAndConnect();
    startSessionMock.mockRejectedValue(new Error('ws failed'));
    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    const s = useConversationalVoiceStore.getState();
    expect(s.dropped).toBe(true);
    expect(s.droppedSessionId).toBe('s1');
    expect(s.errorMessage).toBeNull();
  });

  it('a first-connect failure is an error, not a drop', async () => {
    apiPost.mockImplementation(() => Promise.reject(new Error('boom')));
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    const s = useConversationalVoiceStore.getState();
    expect(s.phase).toBe('error');
    expect(s.dropped).toBe(false);
    expect(s.errorMessage).toContain('boom');
  });

  it('a user end() is never a drop, and resets mute and connectedAt', async () => {
    await startAndConnect();
    useConversationalVoiceStore.getState().setMuted(true);
    await useConversationalVoiceStore.getState().end();
    const s = useConversationalVoiceStore.getState();
    expect([s.dropped, s.isMuted, s.connectedAt]).toEqual([false, false, null]);
  });

  it('dismissDropped clears the dropped flag', async () => {
    useConversationalVoiceStore.setState({ dropped: true });
    useConversationalVoiceStore.getState().dismissDropped();
    expect(useConversationalVoiceStore.getState().dropped).toBe(false);
  });
});

describe('useConversationalVoice - call cues', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    capturedOptions = null;
    startSessionMock.mockClear();
    getUserMedia.mockReset();
    getUserMedia.mockResolvedValue(micStream());
    apiPost.mockReset();
    apiPost.mockImplementation((url: string) =>
      Promise.resolve({ data: url === '/api/voice/v2/sessions' ? BOOTSTRAP : {} })
    );
    Object.values(callCues).forEach(mock => mock.mockClear());
  });

  afterEach(async () => {
    await useConversationalVoiceStore.getState().end();
    vi.useRealTimers();
  });

  it('primes the cue inside the starting click and plays it once the call is live', async () => {
    const starting = useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    // Before anything is awaited: later the click no longer counts as a gesture.
    expect(callCues.primeCallCues).toHaveBeenCalledTimes(1);
    expect(callCues.playReadyCue).not.toHaveBeenCalled();

    await starting;
    expect(callCues.playReadyCue).not.toHaveBeenCalled();

    onConnect();
    expect(callCues.playReadyCue).toHaveBeenCalledTimes(1);
    expect(callCues.releaseCallCues).not.toHaveBeenCalled();
  });

  it('plays it again when a dropped call is back', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    onDisconnect({ reason: 'error', message: 'socket closed', context: new Event('close') });
    expect(callCues.releaseCallCues).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    onConnect();

    expect(callCues.playReadyCue).toHaveBeenCalledTimes(2);
  });

  it('lets go of the audio context when the call never starts', async () => {
    getUserMedia.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));

    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });

    expect(useConversationalVoiceStore.getState().phase).toBe('error');
    expect(callCues.primeCallCues).toHaveBeenCalledTimes(1);
    expect(callCues.playReadyCue).not.toHaveBeenCalled();
    expect(callCues.playEndCue).not.toHaveBeenCalled();
    expect(callCues.releaseCallCues).toHaveBeenCalled();
  });

  it('plays the end cue when a live call is hung up', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();

    await useConversationalVoiceStore.getState().end();

    expect(callCues.playEndCue).toHaveBeenCalledTimes(1);
  });

  it('plays no end cue for a call cancelled before it connected', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });

    await useConversationalVoiceStore.getState().end();

    expect(callCues.playEndCue).not.toHaveBeenCalled();
    expect(callCues.releaseCallCues).toHaveBeenCalled();
  });

  it('plays the end cue once when a call that already failed is then ended', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    apiPost.mockImplementation((url: string) =>
      url === '/api/voice/v2/sessions' ? Promise.reject(new Error('offline')) : Promise.resolve({ data: {} })
    );
    onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    expect(useConversationalVoiceStore.getState().phase).toBe('error');
    expect(callCues.playEndCue).toHaveBeenCalledTimes(1);

    await useConversationalVoiceStore.getState().end();

    expect(callCues.playEndCue).toHaveBeenCalledTimes(1);
  });

  it('plays the end cue when the agent ends the call', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();

    onDisconnect({ reason: 'agent', context: new CloseEvent('close') });

    expect(callCues.playEndCue).toHaveBeenCalledTimes(1);
  });

  it('plays the end cue once when a dropped call cannot be brought back', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
    onConnect();
    const drop = () => onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
    for (let i = 0; i < 3; i++) {
      drop();
      await vi.advanceTimersByTimeAsync(4000);
    }
    expect(callCues.playEndCue).not.toHaveBeenCalled();

    drop();

    expect(useConversationalVoiceStore.getState().phase).toBe('ended');
    expect(callCues.playEndCue).toHaveBeenCalledTimes(1);
  });
});

describe('useConversationalVoice - connection', () => {
  const bootstrapWith = (clientBootstrap: Record<string, unknown>) =>
    apiPost.mockImplementation((url: string) =>
      Promise.resolve({
        data:
          url === '/api/voice/v2/sessions'
            ? { ...BOOTSTRAP, clientBootstrap: { ...BOOTSTRAP.clientBootstrap, ...clientBootstrap } }
            : {},
      })
    );

  beforeEach(() => {
    capturedOptions = null;
    startSessionMock.mockReset();
    startSessionMock.mockImplementation(defaultStartSession);
    getUserMedia.mockReset();
    getUserMedia.mockResolvedValue(micStream());
    apiPost.mockReset();
    bootstrapWith({});
  });

  afterEach(async () => {
    await useConversationalVoiceStore.getState().end();
  });

  it('connects over a WebSocket with the signed URL', async () => {
    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });

    expect(capturedOptions).toMatchObject({ signedUrl: 'wss://example/signed' });
    expect(capturedOptions).not.toHaveProperty('conversationToken');
  });

  // The SDK rejects a signed URL together with a WebRTC connection, so the token has to replace it.
  it('connects over WebRTC with the conversation token when the server sends one', async () => {
    bootstrapWith({ conversationToken: 'livekit-token' });

    await useConversationalVoiceStore.getState().start({ sessionId: 's1' });

    expect(capturedOptions).toMatchObject({ conversationToken: 'livekit-token', connectionType: 'webrtc' });
    expect(capturedOptions).not.toHaveProperty('signedUrl');
    expect(capturedOptions).toMatchObject({ customLlmExtraBody: { b4m_session: 'tok-1' } });
  });

  it('reconnects over WebRTC with the fresh token of the new bootstrap', async () => {
    vi.useFakeTimers();
    try {
      bootstrapWith({ conversationToken: 'token-1' });
      await useConversationalVoiceStore.getState().start({ sessionId: 's1' });
      onConnect();

      bootstrapWith({ conversationToken: 'token-2' });
      onDisconnect({ reason: 'error', message: 'drop', context: new Event('close') });
      await vi.advanceTimersByTimeAsync(1000);

      expect(startSessionMock).toHaveBeenCalledTimes(2);
      expect(capturedOptions).toMatchObject({ conversationToken: 'token-2', connectionType: 'webrtc' });
    } finally {
      vi.useRealTimers();
    }
  });
});
