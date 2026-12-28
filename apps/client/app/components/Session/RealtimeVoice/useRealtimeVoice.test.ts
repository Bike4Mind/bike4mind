import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

interface SessionCallbacks {
  conversationToken: string;
  connectionType: string;
  onConnect: (props: { conversationId: string }) => void;
  onDisconnect: (details: { reason: 'user' | 'agent' | 'error'; message?: string }) => void;
  onModeChange: (props: { mode: 'speaking' | 'listening' }) => void;
  onMessage: (props: { source: 'user' | 'ai'; message: string }) => void;
  onAgentResponseCorrection: (props: { original_agent_response: string; corrected_agent_response: string }) => void;
  onAgentSpeakerChange: (voiceId: string) => void;
  clientTools: Record<string, (params: Record<string, unknown>) => Promise<string>>;
}

const h = vi.hoisted(() => ({
  post: vi.fn(),
  startSession: vi.fn(),
  primeCallCues: vi.fn(),
  playReadyCue: vi.fn(),
  playEndCue: vi.fn(),
  releaseCallCues: vi.fn(),
  currentUser: {
    current: null as {
      preferredRealtimeVoice?: string | null;
      assistantName?: string | null;
      username?: string;
    } | null,
  },
}));

vi.mock('@client/app/contexts/ApiContext', () => ({ api: { post: h.post } }));
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: { getState: () => ({ currentUser: h.currentUser.current }) },
}));
vi.mock('@elevenlabs/client', () => ({ Conversation: { startSession: h.startSession } }));
vi.mock('./callCues', () => ({
  primeCallCues: h.primeCallCues,
  playReadyCue: h.playReadyCue,
  playEndCue: h.playEndCue,
  releaseCallCues: h.releaseCallCues,
}));

const SESSIONS = '/api/voice/realtime/sessions';
const endUrl = (id: string) => `/api/voice/v2/sessions/${id}/end`;
const activityUrl = (id: string) => `/api/voice/v2/sessions/${id}/activity`;

const makeHandle = () => ({
  endSession: vi.fn().mockResolvedValue(undefined),
  setMicMuted: vi.fn(),
  setVolume: vi.fn(),
  getInputVolume: () => 0.4,
  getOutputVolume: () => 0.8,
  sendUserMessage: vi.fn(),
  sendContextualUpdate: vi.fn(),
  sendUserActivity: vi.fn(),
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
  let getUserMedia: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    h.currentUser.current = null;
    getUserMedia = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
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

  // Each test loads its own copy of the module, so a call left up would keep its frame loop and timers
  // running in a worker that later test files share.
  afterEach(() => {
    store.getState().end();
    vi.useRealTimers();
  });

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

  it('reports how long the connect steps took with the first beat only', async () => {
    vi.useFakeTimers();
    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-1' });
    await vi.advanceTimersByTimeAsync(30_000);

    const [first, second] = postsTo(activityUrl('nb-1')).map(call => call[1]);
    expect(first).toEqual({
      connectTimings: {
        settled: expect.any(Number),
        session: expect.any(Number),
        connected: expect.any(Number),
      },
    });
    expect(second).toEqual({});
  });

  it('asks the SDK for agent lines without expressive audio tags', async () => {
    await store.getState().start('nb-1');

    expect(callbacks()).toMatchObject({ stripAudioTags: true });
  });

  describe('web search tool', () => {
    const SEARCH = '/api/tools/web-search';

    it('answers the agent with results from our search route, run as the caller', async () => {
      await store.getState().start('nb-1');
      h.post.mockImplementation(async (url: string) =>
        url === SEARCH ? { data: { result: 'Paris is the capital of France.' } } : { data: {} }
      );

      const answer = await callbacks().clientTools.web_search({ query: 'capital of France' });

      expect(h.post).toHaveBeenCalledWith(SEARCH, { query: 'capital of France', num_results: 3 });
      expect(answer).toBe('Paris is the capital of France.');
    });

    it('fails the tool call with a reason the agent can say when the search is refused', async () => {
      await store.getState().start('nb-1');
      h.post.mockImplementation(async (url: string) => {
        if (url === SEARCH) throw new Error('Rate limit reached');
        return { data: {} };
      });

      await expect(callbacks().clientTools.web_search({ query: 'news' })).rejects.toThrow('Rate limit reached');
      expect(store.getState().phase).toBe('connecting');
    });
  });

  describe('caller data tool', () => {
    const MEMORY = '/api/voice/realtime/memory';

    it("answers the agent from the caller's own data, run as the caller", async () => {
      await store.getState().start('nb-1');
      h.post.mockImplementation(async (url: string, body?: { query?: string }) =>
        url === MEMORY && body?.query === 'my dog' ? { data: { facts: ['Has a dog called Rex'] } } : { data: {} }
      );

      const answer = await callbacks().clientTools.search_user_data({ query: 'my dog' });

      expect(answer).toContain('Saved memory:\n- Has a dog called Rex');
      expect(postsTo(MEMORY).at(-1)!.slice(0, 2)).toEqual([MEMORY, { query: 'my dog', sessionId: 'nb-1' }]);
    });

    it('fails the tool call the agent sees when it sends no query', async () => {
      await store.getState().start('nb-1');

      await expect(callbacks().clientTools.search_user_data({})).rejects.toThrow('A search query is required');
    });
  });

  describe("the caller's memory", () => {
    const MEMORY = '/api/voice/realtime/memory';
    const sessionReply = (body?: { sessionId?: string }) => ({
      data: { sessionId: body?.sessionId ?? 'made-1', isNewSession: !body?.sessionId, conversationToken: 'tok' },
    });
    /** Answers the memory route with `memory()` and everything else as the suite does by default. */
    const answerMemoryWith = (memory: () => unknown) =>
      h.post.mockImplementation(async (url: string, body?: { sessionId?: string }) =>
        url === MEMORY ? memory() : url === SESSIONS ? sessionReply(body) : { data: {} }
      );
    const deferredFacts = () => {
      let resolve!: (facts: string[]) => void;
      const promise = new Promise<{ data: { facts: string[] } }>(done => {
        resolve = facts => done({ data: { facts } });
      });
      return { promise, resolve };
    };

    it('asks for it alongside the call start, without waiting for it', async () => {
      answerMemoryWith(() => new Promise(() => {}));

      await store.getState().start('nb-1');

      expect(postsTo(MEMORY)).toEqual([[MEMORY, { sessionId: 'nb-1' }]]);
      expect(h.startSession).toHaveBeenCalledTimes(1);
      callbacks().onConnect({ conversationId: 'conv-1' });
      expect(store.getState().phase).toBe('connected');
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
    });

    it('asks for it with no notebook when the call starts outside one', async () => {
      await store.getState().start();

      expect(postsTo(MEMORY)).toEqual([[MEMORY, {}]]);
    });

    it('hands it to the agent once the call is connected', async () => {
      answerMemoryWith(() => ({ data: { facts: ['Lives in Lisbon'] } }));
      await store.getState().start('nb-1');
      await flush();
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();

      callbacks().onConnect({ conversationId: 'conv-1' });
      await flush();

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('- Lives in Lisbon');
    });

    it('hands it over when it arrives after the connection', async () => {
      const facts = deferredFacts();
      answerMemoryWith(() => facts.promise);
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
      await flush();
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();

      facts.resolve(['Has a dog']);
      await flush();

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('- Has a dog');
    });

    it('hands it over when the connection is reported before the call handle exists', async () => {
      answerMemoryWith(() => ({ data: { facts: ['Lives in Lisbon'] } }));
      h.startSession.mockImplementation(async (options: SessionCallbacks) => {
        options.onConnect({ conversationId: 'conv-1' });
        return handle;
      });

      await store.getState().start('nb-1');
      await flush();

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
    });

    it('hands it over once when the connection comes back', async () => {
      answerMemoryWith(() => ({ data: { facts: ['Lives in Lisbon'] } }));
      await store.getState().start('nb-1');

      callbacks().onConnect({ conversationId: 'conv-1' });
      await flush();
      callbacks().onConnect({ conversationId: 'conv-1' });
      await flush();

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
    });

    it('sends nothing when the caller has saved nothing', async () => {
      answerMemoryWith(() => ({ data: { facts: [] } }));
      await store.getState().start('nb-1');

      callbacks().onConnect({ conversationId: 'conv-1' });
      await flush();

      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
    });

    it('goes on with the call when the memory cannot be read', async () => {
      answerMemoryWith(() => {
        throw new Error('offline');
      });
      await store.getState().start('nb-1');

      callbacks().onConnect({ conversationId: 'conv-1' });
      await flush();

      expect(store.getState()).toMatchObject({ phase: 'connected', errorMessage: null });
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
    });

    it('does not hand the memory read for an ended call to the next one', async () => {
      const first = deferredFacts();
      const replies = [() => first.promise, () => ({ data: { facts: ['second call fact'] } })];
      answerMemoryWith(() => replies.shift()!());
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
      store.getState().end();
      await flush();

      const secondHandle = makeHandle();
      h.startSession.mockResolvedValue(secondHandle);
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-2' });
      await flush();
      first.resolve(['first call fact']);
      await flush();

      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
      expect(secondHandle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(secondHandle.sendContextualUpdate.mock.calls[0][0]).toContain('- second call fact');
      expect(secondHandle.sendContextualUpdate.mock.calls[0][0]).not.toContain('first call fact');
    });
  });

  describe('repeated presses', () => {
    it('starts one call when start is pressed again before the request is answered', async () => {
      let answer!: (value: unknown) => void;
      h.post.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));

      const first = store.getState().start();
      await store.getState().start();
      await flush();
      expect(store.getState().requesting).toBe(true);
      answer({ data: { sessionId: 'nb-new', isNewSession: true, conversationToken: 'tok' } });
      await first;

      expect(postsTo(SESSIONS)).toHaveLength(1);
      expect(h.startSession).toHaveBeenCalledTimes(1);
      expect(store.getState().requesting).toBe(false);
    });

    it('takes a new start once the previous request failed', async () => {
      h.post.mockRejectedValueOnce(new Error('network'));
      await store.getState().start('nb-1');
      expect(store.getState()).toMatchObject({ phase: 'error', requesting: false });

      await store.getState().start('nb-1');
      expect(h.startSession).toHaveBeenCalledTimes(1);
    });

    it('takes a new start once a call cancelled mid-request was hung up', async () => {
      let answer!: (value: unknown) => void;
      h.post.mockImplementationOnce(() => new Promise(resolve => (answer = resolve)));
      const first = store.getState().start('nb-1');
      await flush();
      store.getState().end();
      expect(store.getState().requesting).toBe(false);
      answer({ data: { sessionId: 'nb-1', isNewSession: false, conversationToken: 'tok' } });
      await first;

      await store.getState().start('nb-1');
      expect(h.startSession).toHaveBeenCalledTimes(1);
    });
  });

  it('leaves opening the microphone to the SDK', async () => {
    await store.getState().start('nb-1');
    await flush();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(h.startSession).toHaveBeenCalledTimes(1);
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

  it("keeps the refusal's code with its message, and clears both on the next start", async () => {
    h.post.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 429, data: { error: 'Daily minutes used', errorCode: 'voice_free_daily_limit' } },
    });
    const seen: [string | null, string | null][] = [];
    const unsubscribe = store.subscribe(s => seen.push([s.errorMessage, s.errorCode]));

    await store.getState().start('nb-1');
    expect(seen.filter(([message]) => message)).toEqual([['Daily minutes used', 'voice_free_daily_limit']]);
    unsubscribe();

    void store.getState().start('nb-1');
    expect(store.getState()).toMatchObject({ phase: 'connecting', errorMessage: null, errorCode: null });
    store.getState().end();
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

  it('keeps one beat and one time limit through a reconnect, and stops both on hang-up', async () => {
    vi.useFakeTimers();
    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-1' });
    await vi.advanceTimersByTimeAsync(10_000);
    callbacks().onConnect({ conversationId: 'conv-1' });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(postsTo(activityUrl('nb-1'))).toHaveLength(2);

    store.getState().end();
    const beats = postsTo(activityUrl('nb-1')).length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(postsTo(activityUrl('nb-1'))).toHaveLength(beats);
  });

  it('knows which notebook the call writes to', async () => {
    await store.getState().start('nb-1');
    expect(store.getState().callSessionId).toBe('nb-1');
  });

  it('settles the hold with a request that outlives the page when the tab closes mid-call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    const added = vi.spyOn(window, 'addEventListener');
    const removed = vi.spyOn(window, 'removeEventListener');
    await store.getState().start('nb-1');
    callbacks().onConnect({ conversationId: 'conv-1' });
    // The connect report was answered; one still in flight is resent instead (callHold.test.ts).
    await flush();
    const onPageHide = added.mock.calls.find(([type]) => type === 'pagehide')?.[1] as EventListener;

    onPageHide(new Event('pagehide'));

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/voice/v2/sessions/nb-1/end',
      expect.objectContaining({ method: 'POST', keepalive: true })
    );
    store.getState().end();
    expect(removed).toHaveBeenCalledWith('pagehide', onPageHide);
    fetchSpy.mockRestore();
    added.mockRestore();
    removed.mockRestore();
  });

  it('sends no notebook for a later call from outside one and reports which notebook the server resolved', async () => {
    const first = vi.fn();
    await store.getState().start(undefined, { onSessionResolved: first });
    expect(postsTo(SESSIONS).at(-1)).toEqual([SESSIONS, { sessionId: undefined }]);
    expect(first).toHaveBeenCalledWith('made-1', true);
    store.getState().end();
    await flush();

    const second = vi.fn();
    await store.getState().start(undefined, { onSessionResolved: second });
    expect(postsTo(SESSIONS).at(-1)).toEqual([SESSIONS, { sessionId: undefined }]);
    expect(second).toHaveBeenCalledWith('made-1', true);
  });

  it('reports an existing notebook as not new', async () => {
    const resolved = vi.fn();
    await store.getState().start('nb-1', { onSessionResolved: resolved });
    expect(resolved).toHaveBeenCalledWith('nb-1', false);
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

  it("silences and restores the agent's voice on the live call only", async () => {
    store.getState().toggleAgentMute();
    expect(store.getState().agentMuted).toBe(false);

    await store.getState().start('nb-1');
    store.getState().toggleAgentMute();
    expect(handle.setVolume).toHaveBeenLastCalledWith({ volume: 0 });
    expect(store.getState().agentMuted).toBe(true);

    store.getState().toggleAgentMute();
    expect(handle.setVolume).toHaveBeenLastCalledWith({ volume: 1 });
    expect(store.getState().agentMuted).toBe(false);
  });

  it('starts every call with the agent audible', async () => {
    await store.getState().start('nb-1');
    store.getState().toggleAgentMute();
    await store.getState().start('nb-1');
    expect(store.getState().agentMuted).toBe(false);
  });

  describe("the agent's audio element", () => {
    const attachAudio = (stream: unknown) => {
      const el = document.createElement('audio');
      Object.defineProperty(el, 'srcObject', { value: stream, configurable: true });
      document.body.appendChild(el);
      return el;
    };
    afterEach(() => document.querySelectorAll('audio').forEach(el => el.remove()));

    // iOS takes no volume from a page, so muting the element is what silences the agent there.
    it('is muted with the agent and unmuted with it', async () => {
      const agent = attachAudio({});
      const other = attachAudio(null);
      await store.getState().start('nb-1');

      store.getState().toggleAgentMute();
      expect(agent.muted).toBe(true);
      expect(other.muted).toBe(false);

      store.getState().toggleAgentMute();
      expect(agent.muted).toBe(false);
    });

    it('comes in muted when attached while the agent is muted', async () => {
      await store.getState().start('nb-1');
      store.getState().toggleAgentMute();

      const late = attachAudio({});
      await flush();
      expect(late.muted).toBe(true);
    });

    it('is muted while a voice sample plays', async () => {
      const agent = attachAudio({});
      await store.getState().start('nb-1');

      store.getState().setSamplePlaying(true);
      expect(agent.muted).toBe(true);
      store.getState().setSamplePlaying(false);
      expect(agent.muted).toBe(false);
    });
  });

  it('silences both directions while a voice sample plays and restores what the caller had set', async () => {
    await store.getState().start('nb-1');
    store.getState().toggleMute();

    store.getState().setSamplePlaying(true);
    expect(handle.setMicMuted).toHaveBeenLastCalledWith(true);
    expect(handle.setVolume).toHaveBeenLastCalledWith({ volume: 0 });

    store.getState().setSamplePlaying(false);
    expect(handle.setMicMuted).toHaveBeenLastCalledWith(true);
    expect(handle.setVolume).toHaveBeenLastCalledWith({ volume: 1 });
  });

  describe('the call intro', () => {
    const SARAH = 'EXAVITQu4vr4xnSDxMaL';
    const provision = () =>
      h.post.mockImplementation(async (url: string) =>
        url === SESSIONS
          ? {
              data: {
                sessionId: 'nb-1',
                isNewSession: false,
                conversationToken: 'tok',
                voiceOverride: true,
                liveVoiceLabels: ['Sarah'],
              },
            }
          : { data: {} }
      );

    it('names the assistant and the user to the agent once the call is live', async () => {
      h.currentUser.current = { assistantName: 'Nova', username: 'kevin' };
      provision();
      await store.getState().start('nb-1');
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();

      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(handle.sendContextualUpdate).toHaveBeenCalledWith(
        'The user calls you "Nova". Answer to that name. The user\'s name is "kevin". Use it sparingly.'
      );
    });

    it('sends the intro when the SDK reports the connect before it hands over the call', async () => {
      h.currentUser.current = { assistantName: 'Nova', username: 'kevin' };
      provision();
      h.startSession.mockImplementation(async (options: SessionCallbacks) => {
        options.onConnect({ conversationId: 'conv-1' });
        expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
        return handle;
      });

      await store.getState().start('nb-1');

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
    });

    it('names only the user when no assistant name is saved', async () => {
      h.currentUser.current = { assistantName: null, username: 'kevin' };
      provision();
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(handle.sendContextualUpdate.mock.calls[0][0]).not.toContain('calls you');
      expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('"kevin"');
    });

    it.each([
      ['there is no signed-in user', null],
      ['neither name is set', { assistantName: null }],
      ['the names hold nothing speakable', { assistantName: '<>', username: '"' }],
    ])('sends nothing when %s', async (_, user) => {
      h.currentUser.current = user;
      provision();
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
    });

    it('does not repeat the intro when the SDK connects again', async () => {
      h.currentUser.current = { assistantName: 'Nova', username: 'kevin' };
      provision();
      await store.getState().start('nb-1');

      callbacks().onConnect({ conversationId: 'conv-1' });
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
    });

    it('goes out before the saved voice switch, so the voice instruction is the latest', async () => {
      h.currentUser.current = { assistantName: 'Nova', username: 'kevin', preferredRealtimeVoice: SARAH };
      provision();
      await store.getState().start('nb-1');

      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(2);
      expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('"Nova"');
      expect(handle.sendContextualUpdate.mock.calls[1][0]).toContain('<Sarah></Sarah>');
    });

    it('still goes out when the agent does not take another voice', async () => {
      h.currentUser.current = { assistantName: 'Nova', preferredRealtimeVoice: SARAH };
      h.post.mockImplementation(async (url: string) =>
        url === SESSIONS
          ? { data: { sessionId: 'nb-1', isNewSession: false, conversationToken: 'tok', voiceOverride: false } }
          : { data: {} }
      );
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('"Nova"');
    });
  });

  describe('the chosen voice', () => {
    const SARAH = 'EXAVITQu4vr4xnSDxMaL';
    const provision = (voiceOverride: boolean | undefined, liveVoiceLabels?: string[]) =>
      h.post.mockImplementation(async (url: string) =>
        url === SESSIONS
          ? {
              data: {
                sessionId: 'nb-1',
                isNewSession: false,
                conversationToken: 'tok',
                voiceOverride,
                liveVoiceLabels,
              },
            }
          : { data: {} }
      );
    const save = (preferredRealtimeVoice: string | null) => {
      h.currentUser.current = { preferredRealtimeVoice };
    };
    const storedPick = async () => (await import('./realtimeVoices')).useRealtimeVoicePreference.getState().voiceId;

    it("starts in the agent's own voice and sends no switch when no voice is saved", async () => {
      provision(true, ['Sarah']);
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(callbacks()).not.toHaveProperty('overrides');
      expect(store.getState()).toMatchObject({ canPickVoice: true, callStartVoiceId: null, callVoiceId: null });
      expect(await storedPick()).toBeNull();
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
    });

    it('seeds the picker with the saved voice and applies it once the call is live', async () => {
      save(SARAH);
      provision(true, ['Sarah']);
      await store.getState().start('nb-1');

      expect(await storedPick()).toBe(SARAH);
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();

      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('<Sarah></Sarah>');
      expect(store.getState()).toMatchObject({ callStartVoiceId: null, callVoiceId: SARAH });
      expect(await storedPick()).toBe(SARAH);
    });

    it('keeps the saved voice as the last update when the memory note goes out after it', async () => {
      save(SARAH);
      h.post.mockImplementation(async (url: string) =>
        url === SESSIONS
          ? {
              data: {
                sessionId: 'nb-1',
                isNewSession: false,
                conversationToken: 'tok',
                voiceOverride: true,
                liveVoiceLabels: ['Sarah'],
              },
            }
          : url === '/api/voice/realtime/memory'
            ? { data: { facts: ['Lives in Lisbon'] } }
            : { data: {} }
      );
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
      await flush();

      const updates = handle.sendContextualUpdate.mock.calls.map(call => call[0] as string);
      expect(updates.some(update => update.includes('- Lives in Lisbon'))).toBe(true);
      expect(updates.at(-1)).toContain('<Sarah></Sarah>');
    });

    it('applies the saved voice once, however often the SDK reports a connect', async () => {
      save(SARAH);
      provision(true, ['Sarah']);
      await store.getState().start('nb-1');

      callbacks().onConnect({ conversationId: 'conv-1' });
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
    });

    it('applies the saved voice when the SDK reports the connect before it hands over the call', async () => {
      save(SARAH);
      provision(true, ['Sarah']);
      h.startSession.mockImplementation(async (options: SessionCallbacks) => {
        options.onConnect({ conversationId: 'conv-1' });
        expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
        return handle;
      });

      await store.getState().start('nb-1');

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(store.getState().callVoiceId).toBe(SARAH);
    });

    it.each([
      ['its label is not among the live voices', true, ['Roger']],
      ['there are no live voices', true, undefined],
      ['the agent does not take another voice', false, ['Sarah']],
      ['the agent does not say whether it takes another voice', undefined, ['Sarah']],
    ] as const)('stays on the agent voice when %s', async (_, voiceOverride, liveVoiceLabels) => {
      save(SARAH);
      provision(voiceOverride, liveVoiceLabels && [...liveVoiceLabels]);
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
      expect(store.getState()).toMatchObject({ phase: 'connected', callVoiceId: null, errorMessage: null });
      expect(await storedPick()).toBeNull();
    });

    it.each(['removed-voice', ''])('treats a saved voice that is not on the list (%j) as none', async saved => {
      save(saved);
      provision(true, ['Sarah']);
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(await storedPick()).toBeNull();
      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
    });

    describe('with the list an admin set', () => {
      const NOVA = { id: 'nova-id', name: 'Nova', label: 'Nova', description: 'Calm', hue: 300 };
      const offer = async (voices: 'default' | 'nova') => {
        const mod = await import('./realtimeVoices');
        const [own] = mod.DEFAULT_REALTIME_VOICES;
        mod.useOfferedRealtimeVoices
          .getState()
          .setVoices(voices === 'nova' ? [own, NOVA] : mod.DEFAULT_REALTIME_VOICES);
      };

      it('starts a call with the list the server last sent', async () => {
        await offer('nova');
        save(NOVA.id);
        provision(true, ['Nova']);
        await store.getState().start('nb-1');
        callbacks().onConnect({ conversationId: 'conv-1' });

        expect(await storedPick()).toBe(NOVA.id);
        expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('<Nova></Nova>');
        expect(store.getState().callVoiceId).toBe(NOVA.id);
      });

      it('keeps the list it started with when the list changes during the call', async () => {
        provision(true, ['Sarah', 'Nova']);
        await store.getState().start('nb-1');
        callbacks().onConnect({ conversationId: 'conv-1' });
        // The opening greeting is never reminded about, so the reply under test must come after it.
        callbacks().onMessage({ source: 'ai', message: 'Hello there.' });
        await offer('nova');

        expect(store.getState().switchVoice(SARAH)).toBe(true);
        callbacks().onMessage({ source: 'ai', message: 'Still the old voice.' });
        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(2);
        expect(handle.sendContextualUpdate.mock.calls[1][0]).toContain('<Sarah></Sarah>');
        expect(store.getState().switchVoice(NOVA.id)).toBe(false);
      });

      it('reads a speaker off the list the call started with as off the list, even once the list has it', async () => {
        provision(true, ['Sarah', 'Nova']);
        await store.getState().start('nb-1');
        callbacks().onConnect({ conversationId: 'conv-1' });
        await offer('nova');
        expect(store.getState().switchVoice(SARAH)).toBe(true);

        callbacks().onAgentSpeakerChange(NOVA.id);
        expect(store.getState().callVoiceId).toBe(SARAH);

        callbacks().onAgentSpeakerChange(SARAH);
        callbacks().onAgentSpeakerChange(NOVA.id);
        expect(store.getState().callVoiceId).toBeNull();
      });
    });

    it.each([false, undefined])(
      'offers no picker when the agent does not take another voice (%s)',
      async voiceOverride => {
        provision(voiceOverride);
        await store.getState().start('nb-1');

        expect(callbacks()).not.toHaveProperty('overrides');
        expect(store.getState()).toMatchObject({ canPickVoice: false, callVoiceId: null });
      }
    );

    describe('moved during a live call', () => {
      const ROGER = 'CwhRBWXzGAHq8TQ4Fs17';
      const goLive = async (liveVoiceLabels: string[] | undefined) => {
        h.post.mockImplementation(async (url: string) =>
          url === SESSIONS
            ? {
                data: {
                  sessionId: 'nb-1',
                  isNewSession: false,
                  conversationToken: 'tok',
                  voiceOverride: true,
                  liveVoiceLabels,
                },
              }
            : { data: {} }
        );
        await store.getState().start('nb-1');
        callbacks().onConnect({ conversationId: 'conv-1' });
      };

      it('tells the agent to wrap its replies in the new voice from the next one', async () => {
        await goLive(['Sarah', 'Roger']);

        expect(store.getState().switchVoice(SARAH)).toBe(true);

        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
        expect(handle.sendContextualUpdate.mock.calls[0][0]).toContain('<Sarah></Sarah>');
        expect(store.getState()).toMatchObject({ callStartVoiceId: null, callVoiceId: SARAH });
      });

      it('reminds the agent when a reply ignores the voice the call moved to, a few times at most', async () => {
        await goLive(['Sarah']);
        store.getState().switchVoice(SARAH);

        callbacks().onMessage({ source: 'ai', message: '<Sarah>Hi there.</Sarah>' });
        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);

        callbacks().onMessage({ source: 'ai', message: 'Still the old voice.' });
        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(2);
        expect(handle.sendContextualUpdate.mock.calls[1][0]).toContain('<Sarah></Sarah>');

        for (let i = 0; i < 5; i++) callbacks().onMessage({ source: 'ai', message: 'Old voice again.' });
        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(4);
      });

      it('reminds the agent to drop the tags when a reply keeps them after moving back', async () => {
        await goLive(['Sarah']);
        store.getState().switchVoice(SARAH);
        store.getState().switchVoice(null);

        callbacks().onMessage({ source: 'ai', message: 'Hello.' });
        callbacks().onMessage({ source: 'ai', message: '<Sarah>Still Sarah.</Sarah>' });

        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(3);
        expect(handle.sendContextualUpdate.mock.calls[2][0]).toContain('no voice tags');
        callbacks().onMessage({ source: 'ai', message: 'Back to normal.' });
        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(3);
      });

      it('leaves a call that never moved alone', async () => {
        await goLive(['Sarah']);
        callbacks().onMessage({ source: 'ai', message: 'Hello.' });
        expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
      });

      it('tells the agent to drop the tags when moving back to the voice the call started with', async () => {
        await goLive(['Sarah']);
        store.getState().switchVoice(SARAH);

        expect(store.getState().switchVoice(null)).toBe(true);

        expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(2);
        expect(handle.sendContextualUpdate.mock.calls[1][0]).toContain('no voice tags');
        expect(store.getState().callVoiceId).toBeNull();
      });

      it('says nothing when the call already speaks with that voice', async () => {
        await goLive(['Sarah']);

        expect(store.getState().switchVoice(null)).toBe(true);
        expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
      });

      it.each([[[]], [undefined]])(
        'leaves the voice to the next call when the agent cannot move to it (%j)',
        async liveVoiceLabels => {
          await goLive(liveVoiceLabels);

          expect(store.getState().switchVoice(SARAH)).toBe(false);

          expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
          expect(store.getState().callVoiceId).toBeNull();
        }
      );

      it('does not move a call that is not live yet', async () => {
        h.post.mockImplementation(async (url: string) =>
          url === SESSIONS
            ? {
                data: {
                  sessionId: 'nb-1',
                  isNewSession: false,
                  conversationToken: 'tok',
                  voiceOverride: true,
                  liveVoiceLabels: ['Sarah'],
                },
              }
            : { data: {} }
        );
        await store.getState().start('nb-1');

        expect(store.getState().switchVoice(SARAH)).toBe(false);
        expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
      });

      it('keeps the agent from starting a reply while a sample plays, until it stops or the call ends', async () => {
        vi.useFakeTimers();
        await goLive(['Sarah']);

        store.getState().setSamplePlaying(true);
        expect(handle.sendUserActivity).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(3_000);
        expect(handle.sendUserActivity).toHaveBeenCalledTimes(3);

        store.getState().setSamplePlaying(false);
        vi.advanceTimersByTime(3_000);
        expect(handle.sendUserActivity).toHaveBeenCalledTimes(3);

        store.getState().setSamplePlaying(true);
        store.getState().end();
        vi.advanceTimersByTime(3_000);
        expect(handle.sendUserActivity).toHaveBeenCalledTimes(4);
      });

      it("shows the voice the agent is heard in, the agent's own for one off the list", async () => {
        await goLive(['Sarah']);

        callbacks().onAgentSpeakerChange(SARAH);
        expect(store.getState().callVoiceId).toBe(SARAH);

        callbacks().onAgentSpeakerChange(ROGER);
        expect(store.getState().callVoiceId).toBeNull();
      });
    });
  });

  describe('the saved voice against what the agent is heard in', () => {
    const SARAH = 'EXAVITQu4vr4xnSDxMaL';
    const ROGER = 'CwhRBWXzGAHq8TQ4Fs17';
    const goLiveWithSavedVoice = async () => {
      h.currentUser.current = { preferredRealtimeVoice: SARAH };
      h.post.mockImplementation(async (url: string) =>
        url === SESSIONS
          ? {
              data: {
                sessionId: 'nb-1',
                isNewSession: false,
                conversationToken: 'tok',
                voiceOverride: true,
                liveVoiceLabels: ['Sarah'],
              },
            }
          : { data: {} }
      );
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
    };
    const agentSays = (message: string) => callbacks().onMessage({ source: 'ai', message });

    it('keeps the saved voice when the greeting plays in the agent voice', async () => {
      await goLiveWithSavedVoice();
      expect(store.getState().callVoiceId).toBe(SARAH);

      callbacks().onAgentSpeakerChange(ROGER);

      expect(store.getState().callVoiceId).toBe(SARAH);
    });

    it('sends nothing for a reply in the saved voice that follows the greeting', async () => {
      await goLiveWithSavedVoice();
      callbacks().onAgentSpeakerChange(ROGER);
      agentSays('Hi, how can I help?');

      callbacks().onAgentSpeakerChange(SARAH);
      agentSays('<Sarah>Sure.</Sarah>');

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
      expect(store.getState().callVoiceId).toBe(SARAH);
    });

    it('also sends nothing for a tagged reply before the agent is heard in the saved voice', async () => {
      await goLiveWithSavedVoice();
      callbacks().onAgentSpeakerChange(ROGER);
      agentSays('Hi, how can I help?');

      agentSays('<Sarah>Sure.</Sarah>');

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);
    });

    it('reminds the agent of the saved voice when a reply after the greeting is untagged', async () => {
      await goLiveWithSavedVoice();
      callbacks().onAgentSpeakerChange(ROGER);
      agentSays('Hi, how can I help?');

      agentSays('Plain reply.');

      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(2);
      expect(handle.sendContextualUpdate.mock.calls[1][0]).toContain('<Sarah></Sarah>');
    });

    it('goes back to following the speaker once the agent has been heard in the saved voice', async () => {
      await goLiveWithSavedVoice();
      callbacks().onAgentSpeakerChange(ROGER);
      expect(store.getState().callVoiceId).toBe(SARAH);

      callbacks().onAgentSpeakerChange(SARAH);
      expect(store.getState().callVoiceId).toBe(SARAH);
      callbacks().onAgentSpeakerChange(ROGER);

      expect(store.getState().callVoiceId).toBeNull();
    });

    it('holds a voice picked during the call against the agent voice the same way', async () => {
      await goLiveWithSavedVoice();
      callbacks().onAgentSpeakerChange(SARAH);
      store.getState().switchVoice(null);
      store.getState().switchVoice(SARAH);

      callbacks().onAgentSpeakerChange(ROGER);

      expect(store.getState().callVoiceId).toBe(SARAH);
    });

    it('lets the agent voice stand once the call has moved back to it', async () => {
      await goLiveWithSavedVoice();
      store.getState().switchVoice(null);

      callbacks().onAgentSpeakerChange(ROGER);

      expect(store.getState().callVoiceId).toBeNull();
    });

    it('never reminds the agent about the opening greeting, only about later replies', async () => {
      h.post.mockImplementation(async (url: string) =>
        url === SESSIONS
          ? {
              data: {
                sessionId: 'nb-1',
                isNewSession: false,
                conversationToken: 'tok',
                voiceOverride: true,
                liveVoiceLabels: ['Sarah'],
              },
            }
          : { data: {} }
      );
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
      store.getState().switchVoice(SARAH);

      agentSays('Hello, how can I help?');
      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(1);

      agentSays('Untagged again.');
      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(2);
    });

    it('treats the first agent message of the next call as its greeting too', async () => {
      await goLiveWithSavedVoice();
      agentSays('Hello.');
      agentSays('Untagged.');
      expect(handle.sendContextualUpdate).toHaveBeenCalledTimes(2);

      await goLiveWithSavedVoice();
      handle.sendContextualUpdate.mockClear();
      agentSays('Hello again.');

      expect(handle.sendContextualUpdate).not.toHaveBeenCalled();
    });
  });

  describe('call cues', () => {
    it('primes the cues when a call starts and plays the ready cue on connect', async () => {
      const starting = store.getState().start('nb-1');
      expect(h.primeCallCues).toHaveBeenCalledTimes(1);
      await starting;
      expect(h.playReadyCue).not.toHaveBeenCalled();

      callbacks().onConnect({ conversationId: 'conv-1' });
      expect(h.playReadyCue).toHaveBeenCalledTimes(1);
    });

    it('plays the end cue when a connected call is ended', async () => {
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      store.getState().end();
      expect(h.playEndCue).toHaveBeenCalledTimes(1);
      expect(h.releaseCallCues).not.toHaveBeenCalled();
    });

    it('plays the end cue when the agent hangs up', async () => {
      vi.useFakeTimers();
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
      await vi.advanceTimersByTimeAsync(5000);

      callbacks().onDisconnect({ reason: 'agent' });
      expect(h.playEndCue).toHaveBeenCalledTimes(1);
      expect(h.releaseCallCues).not.toHaveBeenCalled();
    });

    it('releases the cues instead when a call that never connected ends', async () => {
      await store.getState().start('nb-1');

      store.getState().end();
      expect(h.releaseCallCues).toHaveBeenCalledTimes(1);
      expect(h.playEndCue).not.toHaveBeenCalled();
    });

    it('releases the cues when the call cannot start', async () => {
      h.post.mockRejectedValueOnce(new Error('nope'));
      await store.getState().start('nb-1');
      expect(h.releaseCallCues).toHaveBeenCalledTimes(1);
      expect(h.playEndCue).not.toHaveBeenCalled();
    });
  });

  describe('a dropped call', () => {
    const connectAndWait = async (ms: number, sessionId: string | null = 'nb-1') => {
      vi.useFakeTimers();
      await store.getState().start(sessionId ?? undefined);
      callbacks().onConnect({ conversationId: 'conv-1' });
      await vi.advanceTimersByTimeAsync(ms);
    };

    it('is marked dropped, for its notebook, when an error cuts a call that had been live', async () => {
      await connectAndWait(3001);
      const connectedAt = store.getState().connectedAt;

      callbacks().onDisconnect({ reason: 'error', message: 'ice failed' });

      expect(store.getState()).toMatchObject({
        phase: 'error',
        dropped: true,
        droppedSessionId: 'nb-1',
        connectedAt,
      });
      expect(connectedAt).not.toBeNull();
    });

    it('is not dropped when an error comes within 3 seconds of connecting', async () => {
      await connectAndWait(2999);

      callbacks().onDisconnect({ reason: 'error' });

      expect(store.getState()).toMatchObject({ phase: 'error', dropped: false, droppedSessionId: null });
    });

    it('is not dropped when the call fails before it connects', async () => {
      await store.getState().start('nb-1');
      callbacks().onDisconnect({ reason: 'error' });
      expect(store.getState()).toMatchObject({ phase: 'error', dropped: false });
    });

    it("records the server's notebook for a drop of a call started outside one", async () => {
      await connectAndWait(4000, null);
      callbacks().onDisconnect({ reason: 'error' });
      expect(store.getState()).toMatchObject({ dropped: true, droppedSessionId: 'made-1' });
    });

    it('is cleared by dismissDropped, which keeps the rest of the error state', async () => {
      await connectAndWait(4000);
      callbacks().onDisconnect({ reason: 'error' });

      store.getState().dismissDropped();

      expect(store.getState()).toMatchObject({ dropped: false, droppedSessionId: null, phase: 'error' });
    });

    it('is cleared when a new call starts', async () => {
      await connectAndWait(4000);
      callbacks().onDisconnect({ reason: 'error' });

      await store.getState().start('nb-1');

      expect(store.getState()).toMatchObject({ dropped: false, droppedSessionId: null, connectedAt: null });
    });
  });

  describe('sendText', () => {
    it('refuses while there is no call or it is still connecting', async () => {
      expect(store.getState().sendText('hi')).toBe(false);

      await store.getState().start('nb-1');
      expect(store.getState().sendText('hi')).toBe(false);
      expect(handle.sendUserMessage).not.toHaveBeenCalled();
    });

    it('sends trimmed text to the agent while connected', async () => {
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(store.getState().sendText('  hello there \n')).toBe(true);
      expect(handle.sendUserMessage).toHaveBeenCalledWith('hello there');
    });

    it('refuses blank text', async () => {
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });

      expect(store.getState().sendText('   ')).toBe(false);
      expect(handle.sendUserMessage).not.toHaveBeenCalled();
    });

    it('refuses once the call has ended', async () => {
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
      store.getState().end();

      expect(store.getState().sendText('late')).toBe(false);
      expect(handle.sendUserMessage).not.toHaveBeenCalled();
    });
  });

  describe('saving the call to the notebook', () => {
    const TURNS = '/api/voice/realtime/sessions/nb-1/turns';
    const turnPosts = () => postsTo(TURNS).map(call => call[1] as { turnId: string; prompt: string; reply: string });

    beforeEach(() => {
      h.post.mockImplementation(async (url: string, body?: { sessionId?: string; turnId?: string }) => {
        if (url === SESSIONS) {
          return {
            data: { sessionId: body?.sessionId ?? 'made-1', isNewSession: !body?.sessionId, conversationToken: 'tok' },
          };
        }
        if (url === TURNS) return { data: { quest: { id: body?.turnId } } };
        return { data: {} };
      });
    });

    const connect = async () => {
      await store.getState().start('nb-1');
      callbacks().onConnect({ conversationId: 'conv-1' });
    };

    it('posts the caller line, then the answer with the same turn id and the accumulated state', async () => {
      await connect();

      callbacks().onMessage({ source: 'user', message: ' hello ' });
      await flush();
      callbacks().onMessage({ source: 'ai', message: 'Hi there' });
      await flush();

      const posts = turnPosts();
      expect(posts).toHaveLength(2);
      expect(posts[0]).toEqual({ turnId: expect.any(String), prompt: 'hello', reply: '' });
      expect(posts[1]).toEqual({ turnId: posts[0].turnId, prompt: 'hello', reply: 'Hi there' });
    });

    it('starts a new turn for the next caller line after an answer', async () => {
      await connect();
      callbacks().onMessage({ source: 'user', message: 'one' });
      await flush();
      callbacks().onMessage({ source: 'ai', message: 'first' });
      await flush();
      callbacks().onMessage({ source: 'user', message: 'two' });
      await flush();

      const posts = turnPosts();
      expect(posts.at(-1)).toMatchObject({ prompt: 'two', reply: '' });
      expect(posts.at(-1)!.turnId).not.toBe(posts[0].turnId);
    });

    it('ignores blank messages', async () => {
      await connect();
      callbacks().onMessage({ source: 'user', message: '   ' });
      await flush();
      expect(turnPosts()).toHaveLength(0);
    });

    it('re-posts the answer cut back to what was heard on a correction', async () => {
      await connect();
      callbacks().onMessage({ source: 'user', message: 'tell me' });
      await flush();
      callbacks().onMessage({ source: 'ai', message: 'one two three four' });
      await flush();

      callbacks().onAgentResponseCorrection({
        original_agent_response: 'one two three four',
        corrected_agent_response: 'one two...',
      });
      await flush();

      const posts = turnPosts();
      expect(posts.at(-1)).toMatchObject({ prompt: 'tell me', reply: 'one two...' });
      expect(posts.at(-1)!.turnId).toBe(posts[0].turnId);
    });

    it('saves the answer without the tags that pick its voice', async () => {
      await connect();
      callbacks().onMessage({ source: 'user', message: 'hi' });
      await flush();
      callbacks().onMessage({ source: 'ai', message: '<Sarah>Hello there.</Sarah>' });
      await flush();
      callbacks().onAgentResponseCorrection({
        original_agent_response: '<Sarah>Hello there.</Sarah>',
        corrected_agent_response: '<Sarah>Hello...</Sarah>',
      });
      await flush();

      const posts = turnPosts();
      expect(posts[1]).toMatchObject({ prompt: 'hi', reply: 'Hello there.' });
      expect(posts.at(-1)).toMatchObject({ prompt: 'hi', reply: 'Hello...' });
    });

    it('keeps the pauses the provider reports as dots out of the chat', async () => {
      await connect();
      callbacks().onMessage({ source: 'user', message: 'hi' });
      await flush();
      callbacks().onMessage({ source: 'ai', message: 'Hello there.' });
      await flush();
      callbacks().onMessage({ source: 'user', message: '...' });
      await flush();
      callbacks().onMessage({ source: 'ai', message: 'Are you still there?' });
      await flush();

      const posts = turnPosts();
      expect(posts.map(post => post.prompt)).not.toContain('...');
      expect(posts).toContainEqual(expect.objectContaining({ prompt: 'hi', reply: 'Hello there.' }));
      expect(posts.at(-1)).toMatchObject({ prompt: '', reply: 'Are you still there?' });
    });

    it('posts nothing for a correction that matches no answer', async () => {
      await connect();
      callbacks().onAgentResponseCorrection({ original_agent_response: 'nope', corrected_agent_response: 'n' });
      await flush();
      expect(turnPosts()).toHaveLength(0);
    });

    it('records typed text as a caller line', async () => {
      await connect();

      expect(store.getState().sendText('  typed question ')).toBe(true);
      await flush();

      expect(turnPosts()).toEqual([{ turnId: expect.any(String), prompt: 'typed question', reply: '' }]);
    });

    it('tells listeners the saved quest with its notebook', async () => {
      const { onRealtimeTurnSaved } = await import('./callTranscript');
      const heard = vi.fn();
      const stop = onRealtimeTurnSaved(heard);
      await connect();

      callbacks().onMessage({ source: 'user', message: 'hi' });
      await flush();

      const turnId = turnPosts()[0].turnId;
      expect(heard).toHaveBeenCalledWith('nb-1', { id: turnId });

      stop();
      callbacks().onMessage({ source: 'ai', message: 'yo' });
      await flush();
      expect(heard).toHaveBeenCalledTimes(1);
    });

    it('writes nothing for callbacks that arrive after the call ended', async () => {
      await connect();
      const stale = callbacks();
      store.getState().end();

      stale.onMessage({ source: 'user', message: 'late' });
      stale.onMessage({ source: 'ai', message: 'late' });
      stale.onAgentResponseCorrection({ original_agent_response: 'late', corrected_agent_response: 'l' });
      await flush();

      expect(turnPosts()).toHaveLength(0);
    });
  });
});
