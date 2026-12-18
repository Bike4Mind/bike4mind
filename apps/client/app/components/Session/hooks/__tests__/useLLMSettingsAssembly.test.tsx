import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { getWorkspaceSurface, type B4MLLMTools } from '@bike4mind/common';

// Controllable LLM-store state. The hook reads it via `useLLM(useShallow(...))`;
// the mock applies the (shallow-wrapped) selector to this object.
const llmState = {
  temperature: undefined as number | undefined,
  top_p: undefined as number | undefined,
  n: undefined as number | undefined,
  toolMode: 'smart' as 'smart' | 'fast',
  tools: [] as B4MLLMTools[],
};

vi.mock('@client/app/contexts/LLMContext', () => ({
  useLLM: (selector: (s: typeof llmState) => unknown) => selector(llmState),
}));

const userState = { currentUser: { preferences: { hiddenSurfaces: [] as string[] } } };
vi.mock('@client/app/contexts/UserContext', () => ({
  useUser: (selector: (s: typeof userState) => unknown) => selector(userState),
}));

const configState = { toolAvailability: undefined as Record<string, boolean> | undefined };
vi.mock('@client/app/hooks/data/settings', () => ({
  useConfig: () => ({ data: { toolAvailability: configState.toolAvailability } }),
}));

const { toastInfo, toastError } = vi.hoisted(() => ({ toastInfo: vi.fn(), toastError: vi.fn() }));
vi.mock('sonner', () => ({
  toast: { info: (m: string) => toastInfo(m), error: (m: string) => toastError(m) },
}));

const { recommendToolsMock, mergeToolsMock } = vi.hoisted(() => ({
  recommendToolsMock: vi.fn(),
  mergeToolsMock: vi.fn(),
}));
vi.mock('@client/app/utils/toolRecommender', () => ({
  recommendTools: (p: string) => recommendToolsMock(p),
  mergeTools: (r: unknown, t: unknown) => mergeToolsMock(r, t),
}));

import { useLLMSettingsAssembly } from '../useLLMSettingsAssembly';
import { useSmartToolMemory } from '../smartToolMemory';
import { FIXTURE_WORKSPACE_ID, premiumWorkspaceSurfaces } from '@client/__tests__/fixtures/workspaceSurfaces';

vi.mock(
  '@bike4mind/server-utils/premium-generated/premiumWorkspaceSurfaces.generated',
  () => import('@client/__tests__/fixtures/workspaceSurfaces')
);

const render = () => renderHook(() => useLLMSettingsAssembly()).result;

beforeEach(() => {
  vi.clearAllMocks();
  llmState.temperature = undefined;
  llmState.top_p = undefined;
  llmState.n = undefined;
  llmState.toolMode = 'smart';
  llmState.tools = [];
  configState.toolAvailability = undefined;
  userState.currentUser.preferences.hiddenSurfaces = [];
  useSmartToolMemory.setState({ bySession: {} });
});

describe('useLLMSettingsAssembly › assembleSettings', () => {
  it('forwards store sampling params, stream, and clamped max_tokens', () => {
    llmState.temperature = 0.5;
    llmState.top_p = 0.8;
    llmState.n = 3;

    const settings = render().current.assembleSettings({ stream: true, safeMaxTokens: 4096 });

    expect(settings).toEqual({
      temperature: 0.5,
      top_p: 0.8,
      n: 3,
      stream: true,
      stop: null,
      max_tokens: 4096,
      presence_penalty: 0,
      frequency_penalty: 0,
      logit_bias: {},
    });
  });

  it('applies defaults (0.9 / 1 / 1) when sampling params are undefined', () => {
    const settings = render().current.assembleSettings({ stream: false, safeMaxTokens: 100 });

    expect(settings.temperature).toBe(0.9);
    expect(settings.top_p).toBe(1);
    expect(settings.n).toBe(1);
    expect(settings.stream).toBe(false);
    expect(settings.max_tokens).toBe(100);
  });
});

describe('useLLMSettingsAssembly › resolveTools', () => {
  describe('Smart mode always offers the web tools', () => {
    const resolve = (extra: Record<string, unknown> = {}) => {
      llmState.toolMode = 'smart';
      recommendToolsMock.mockReturnValue([]);
      mergeToolsMock.mockImplementation((_r: unknown, t: B4MLLMTools[]) => Array.from(new Set(t)));
      return render().current.resolveTools({ prompt: 'I heard Polygon rebranded', supportsTools: true, ...extra });
    };

    it('offers web_search and web_fetch when no keyword matched', () => {
      expect(resolve().effectiveTools).toEqual(['web_search', 'web_fetch']);
      expect(toastInfo).not.toHaveBeenCalled();
    });

    it('keeps the user pinned tools alongside, without duplicates', () => {
      llmState.tools = ['web_search', 'dice_roll'] as B4MLLMTools[];
      expect(resolve().effectiveTools).toEqual(['web_search', 'dice_roll', 'web_fetch']);
    });

    it('leaves out web_search when the deployment has no search provider', () => {
      configState.toolAvailability = { web_search: false };
      expect(resolve().effectiveTools).toEqual(['web_fetch']);
    });

    it('leaves out a tool the session denies', () => {
      expect(resolve({ deniedTools: ['web_search'] }).effectiveTools).toEqual(['web_fetch']);
    });

    it('offers nothing extra under "Only tools I pick"', () => {
      llmState.tools = ['dice_roll'] as B4MLLMTools[];
      expect(resolve({ skipAutoOffers: true }).effectiveTools).toEqual(['dice_roll']);
    });

    it('offers nothing when the model cannot run tools', () => {
      expect(resolve({ supportsTools: false }).effectiveTools).toEqual([]);
    });

    it('offers nothing in Fast mode', () => {
      llmState.toolMode = 'fast';
      expect(render().current.resolveTools({ prompt: 'x', supportsTools: true }).effectiveTools).toEqual([]);
    });
  });

  it('returns no tools (and never refuses) when the model cannot run tools', () => {
    llmState.tools = ['web_search'] as B4MLLMTools[];
    const result = render().current.resolveTools({ prompt: 'hi', supportsTools: false });

    expect(result).toEqual({ effectiveTools: [], refused: false });
    expect(recommendToolsMock).not.toHaveBeenCalled();
  });

  it('Smart mode merges recommendations and toasts only the auto-selected ones', () => {
    llmState.toolMode = 'smart';
    llmState.tools = ['web_search'] as B4MLLMTools[];
    recommendToolsMock.mockReturnValue([
      { tool: 'web_search', reason: 'already selected' },
      { tool: 'web_fetch', reason: 'fetch a URL' },
    ]);
    mergeToolsMock.mockReturnValue(['web_search', 'web_fetch'] as B4MLLMTools[]);

    const result = render().current.resolveTools({ prompt: 'open example.com', supportsTools: true });

    expect(result).toEqual({ effectiveTools: ['web_search', 'web_fetch'], refused: false });
    // Only `web_fetch` is newly auto-selected (web_search was already in `tools`).
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith('Smart tools: fetch a URL');
  });

  describe('Smart mode with session-denied tools', () => {
    const recommend = () => {
      llmState.toolMode = 'smart';
      llmState.tools = ['web_search'] as B4MLLMTools[];
      recommendToolsMock.mockReturnValue([
        { tool: 'dice_roll', reason: 'roll some dice' },
        { tool: 'web_fetch', reason: 'fetch a URL' },
      ]);
      mergeToolsMock.mockReturnValue(['web_search', 'dice_roll', 'web_fetch'] as B4MLLMTools[]);
    };

    it('does not name a denied tool in the toast', () => {
      recommend();
      render().current.resolveTools({ prompt: 'x', supportsTools: true, deniedTools: ['dice_roll'] });
      expect(toastInfo).toHaveBeenCalledTimes(1);
      expect(toastInfo).toHaveBeenCalledWith('Smart tools: fetch a URL');
    });

    it('does not toast at all when the only new recommendation is denied', () => {
      llmState.toolMode = 'smart';
      llmState.tools = ['web_search'] as B4MLLMTools[];
      recommendToolsMock.mockReturnValue([{ tool: 'dice_roll', reason: 'roll some dice' }]);
      mergeToolsMock.mockReturnValue(['web_search', 'dice_roll'] as B4MLLMTools[]);
      render().current.resolveTools({ prompt: 'x', supportsTools: true, deniedTools: ['dice_roll'] });
      expect(toastInfo).not.toHaveBeenCalled();
    });

    // The server denylist is the gate; the client payload is deliberately left alone.
    it('still sends the denied tool in effectiveTools', () => {
      recommend();
      const result = render().current.resolveTools({ prompt: 'x', supportsTools: true, deniedTools: ['dice_roll'] });
      expect(result.effectiveTools).toEqual(['web_search', 'dice_roll', 'web_fetch']);
    });

    // Control: without a denylist the same recommendations are all named.
    it('names every recommendation when no denylist is given', () => {
      recommend();
      render().current.resolveTools({ prompt: 'x', supportsTools: true });
      expect(toastInfo).toHaveBeenCalledWith('Smart tools: roll some dice, fetch a URL');
    });
  });

  it('Smart mode does not toast when nothing new was auto-selected', () => {
    llmState.toolMode = 'smart';
    llmState.tools = ['web_search'] as B4MLLMTools[];
    recommendToolsMock.mockReturnValue([{ tool: 'web_search', reason: 'already selected' }]);
    mergeToolsMock.mockReturnValue(['web_search'] as B4MLLMTools[]);

    render().current.resolveTools({ prompt: 'x', supportsTools: true });

    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('skipAutoOffers skips the recommender entirely in Smart mode - only the picked tools ride', () => {
    llmState.toolMode = 'smart';
    llmState.tools = ['web_search'] as B4MLLMTools[];

    const result = render().current.resolveTools({
      prompt: 'search my documents for the Q3 report',
      supportsTools: true,
      skipAutoOffers: true,
    });

    expect(result).toEqual({ effectiveTools: ['web_search'], refused: false });
    expect(recommendToolsMock).not.toHaveBeenCalled();
    expect(mergeToolsMock).not.toHaveBeenCalled();
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('Fast mode strips all tools', () => {
    llmState.toolMode = 'fast';
    llmState.tools = ['web_search'] as B4MLLMTools[];

    const result = render().current.resolveTools({ prompt: 'x', supportsTools: true });

    expect(result).toEqual({ effectiveTools: [], refused: false });
    expect(recommendToolsMock).not.toHaveBeenCalled();
  });

  it('briefcase override on a tool-capable model wins and short-circuits the Smart ladder', () => {
    // The override short-circuits the ladder entirely: recommendTools is NOT run and
    // the "Smart tools" toast does NOT fire for tools the override would only replace.
    llmState.toolMode = 'smart';
    llmState.tools = [] as B4MLLMTools[];

    const result = render().current.resolveTools({
      prompt: 'x',
      supportsTools: true,
      toolsOverride: ['web_search'] as B4MLLMTools[],
    });

    expect(result).toEqual({ effectiveTools: ['web_search'], refused: false });
    expect(recommendToolsMock).not.toHaveBeenCalled();
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('briefcase override on a non-tool model REFUSES the send and toasts an error', () => {
    const result = render().current.resolveTools({
      prompt: 'x',
      supportsTools: false,
      toolsOverride: ['web_search'] as B4MLLMTools[],
    });

    expect(result.refused).toBe(true);
    expect(result.effectiveTools).toEqual([]);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining('requires tools (web_search) that'));
  });

  it('refusal message omits the empty parenthetical when the override is fully stripped', () => {
    // Every requested tool is integration-gated (BRIEFCASE_DISALLOWED_TOOLS), so the
    // override strips to []. On a non-tool model the refusal must NOT read "tools ()".
    const result = render().current.resolveTools({
      prompt: 'x',
      supportsTools: false,
      toolsOverride: ['blog_publish'] as B4MLLMTools[],
    });

    expect(result.refused).toBe(true);
    expect(toastError).toHaveBeenCalledTimes(1);
    const msg = toastError.mock.calls[0][0] as string;
    expect(msg).not.toMatch(/\(\s*\)/); // no "()" or "( )"
    expect(msg).toContain('requires tools that the current model');
  });
});

describe('useLLMSettingsAssembly - resolveTools with a hidden workspace', () => {
  const toolNamePrefix = getWorkspaceSurface(FIXTURE_WORKSPACE_ID, premiumWorkspaceSurfaces)?.toolNamePrefix;
  if (!toolNamePrefix) throw new Error('FIXTURE_WORKSPACE_ID has no registered toolNamePrefix');
  const OPTI_TOOL = `${toolNamePrefix}schedule` as B4MLLMTools;

  beforeEach(() => {
    userState.currentUser.preferences.hiddenSurfaces = [FIXTURE_WORKSPACE_ID];
    llmState.toolMode = 'smart';
  });

  it('never auto-recommends or toasts a hidden-surface tool outside that surface', () => {
    recommendToolsMock.mockReturnValue([{ tool: OPTI_TOOL, reason: 'Optimization Solver' }]);
    mergeToolsMock.mockImplementation((recs: { tool: B4MLLMTools }[], tools: B4MLLMTools[]) => [
      ...tools,
      ...recs.map(r => r.tool),
    ]);

    const result = render().current.resolveTools({ prompt: 'optimize my shifts', supportsTools: true });

    expect(result.effectiveTools).not.toContain(OPTI_TOOL);
    expect(mergeToolsMock).toHaveBeenCalledWith([], ['web_search', 'web_fetch']);
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('drops a pinned hidden-surface tool from the send outside that surface', () => {
    llmState.tools = ['web_search', OPTI_TOOL] as B4MLLMTools[];
    recommendToolsMock.mockReturnValue([]);
    mergeToolsMock.mockReturnValue(['web_search', OPTI_TOOL] as B4MLLMTools[]);

    const result = render().current.resolveTools({ prompt: 'x', supportsTools: true, activeSurface: null });

    expect(result.effectiveTools).toEqual(['web_search']);
  });

  it('keeps a hidden-surface tool a briefcase override names explicitly', () => {
    const result = render().current.resolveTools({
      prompt: 'x',
      supportsTools: true,
      toolsOverride: [OPTI_TOOL],
      activeSurface: null,
    });

    expect(result).toEqual({ effectiveTools: [OPTI_TOOL], refused: false });
    expect(recommendToolsMock).not.toHaveBeenCalled();
  });

  it('keeps a pinned hidden-surface tool when auto-offers are off', () => {
    llmState.tools = [OPTI_TOOL] as B4MLLMTools[];

    const result = render().current.resolveTools({ prompt: 'x', supportsTools: true, skipAutoOffers: true });

    expect(result.effectiveTools).toEqual([OPTI_TOOL]);
  });

  it('keeps the tool for a session inside that surface', () => {
    llmState.tools = [OPTI_TOOL] as B4MLLMTools[];
    recommendToolsMock.mockReturnValue([]);
    mergeToolsMock.mockReturnValue([OPTI_TOOL] as B4MLLMTools[]);

    const result = render().current.resolveTools({
      prompt: 'x',
      supportsTools: true,
      activeSurface: FIXTURE_WORKSPACE_ID,
    });

    expect(result.effectiveTools).toEqual([OPTI_TOOL]);
  });

  it('keeps the tool again once the surface is unhidden', () => {
    userState.currentUser.preferences.hiddenSurfaces = [];
    llmState.tools = [OPTI_TOOL] as B4MLLMTools[];
    recommendToolsMock.mockReturnValue([]);
    mergeToolsMock.mockReturnValue([OPTI_TOOL] as B4MLLMTools[]);

    const result = render().current.resolveTools({ prompt: 'x', supportsTools: true });

    expect(result.effectiveTools).toEqual([OPTI_TOOL]);
  });
});

describe('useLLMSettingsAssembly - Smart mode remembers recommendations per session', () => {
  const send = (prompt: string, sessionId?: string, deniedTools?: string[]) =>
    render().current.resolveTools({ prompt, supportsTools: true, sessionId, deniedTools });
  const lastManualTools = () => mergeToolsMock.mock.calls.at(-1)?.[1];

  beforeEach(() => {
    mergeToolsMock.mockReturnValue([]);
  });

  it('keeps offering a tool recommended on an earlier turn of the same session', () => {
    recommendToolsMock.mockReturnValueOnce([{ tool: 'wolfram_alpha', reason: 'Wolfram Alpha' }]);
    send('what is the derivative of x^2', 'session-1');

    recommendToolsMock.mockReturnValueOnce([]);
    send('thanks, and why?', 'session-1');

    expect(lastManualTools()).toEqual(['wolfram_alpha', 'web_search', 'web_fetch']);
  });

  it('does not carry a tool into another session', () => {
    recommendToolsMock.mockReturnValueOnce([{ tool: 'wolfram_alpha', reason: 'Wolfram Alpha' }]);
    send('what is the derivative of x^2', 'session-1');

    recommendToolsMock.mockReturnValueOnce([]);
    send('hello', 'session-2');

    expect(lastManualTools()).toEqual(['web_search', 'web_fetch']);
  });

  it('only toasts the tools this prompt recommended, not the remembered ones', () => {
    recommendToolsMock.mockReturnValueOnce([{ tool: 'wolfram_alpha', reason: 'Wolfram Alpha' }]);
    send('what is the derivative of x^2', 'session-1');
    toastInfo.mockClear();

    recommendToolsMock.mockReturnValueOnce([]);
    send('thanks', 'session-1');

    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('never remembers a tool that forces complex classification', () => {
    recommendToolsMock.mockReturnValueOnce([{ tool: 'image_generation', reason: 'Image Gen' }]);
    send('generate a cat image', 'session-1');

    recommendToolsMock.mockReturnValueOnce([]);
    send('thanks', 'session-1');

    expect(lastManualTools()).toEqual(['web_search', 'web_fetch']);
  });

  it('drops a remembered tool the session has since denied', () => {
    recommendToolsMock.mockReturnValueOnce([{ tool: 'wolfram_alpha', reason: 'Wolfram Alpha' }]);
    send('what is the derivative of x^2', 'session-1');

    recommendToolsMock.mockReturnValueOnce([]);
    send('thanks', 'session-1', ['wolfram_alpha']);

    expect(lastManualTools()).toEqual(['web_search', 'web_fetch']);
  });

  it('does not recommend or remember a tool whose key is missing', () => {
    configState.toolAvailability = { wolfram_alpha: false };
    recommendToolsMock.mockReturnValue([{ tool: 'wolfram_alpha', reason: 'Wolfram Alpha' }]);

    send('what is the derivative of x^2', 'session-1');

    expect(mergeToolsMock).toHaveBeenLastCalledWith([], ['web_search', 'web_fetch']);
    expect(toastInfo).not.toHaveBeenCalled();
    expect(useSmartToolMemory.getState().bySession['session-1']).toBeUndefined();
  });

  it('remembers nothing without a session id', () => {
    recommendToolsMock.mockReturnValueOnce([{ tool: 'wolfram_alpha', reason: 'Wolfram Alpha' }]);
    send('what is the derivative of x^2');

    expect(useSmartToolMemory.getState().bySession).toEqual({});
  });
});
