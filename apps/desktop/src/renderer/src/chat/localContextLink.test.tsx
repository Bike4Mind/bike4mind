// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ModelSettings } from '@shared/modelSettings';
import { NO_LOCAL_MODEL } from '@shared/chat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isComputerOllamaModel, useLocalContextLink, type LocalContextTarget } from './localContextLink';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const getModelSettings = vi.fn<(modelId: string) => Promise<ModelSettings | null>>();
let root: Root | null = null;
let announceModelsChanged: (() => void) | undefined;
let seen: LocalContextTarget | undefined;

function Probe({ modelId }: { modelId: string | null }) {
  seen = useLocalContextLink(modelId);
  return null;
}

function show(modelId: string | null) {
  act(() => root?.render(<Probe modelId={modelId} />));
}

const settle = () => act(async () => {});

beforeEach(() => {
  seen = undefined;
  getModelSettings.mockReset();
  getModelSettings.mockResolvedValue(null);
  vi.stubGlobal('b4m', {
    chat: {
      getModelSettings,
      onModelsChanged: (listener: () => void) => {
        announceModelsChanged = listener;
        return () => {
          announceModelsChanged = undefined;
        };
      },
    },
  });
  root = createRoot(document.createElement('div'));
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('isComputerOllamaModel', () => {
  it.each([
    ['local:ollama:qwen3:8b', true],
    ['local:ollama%3A127.0.0.1%3A11435:qwen3:8b', false],
    ['local:srv-abc:qwen3:8b', false],
    ['local:ollamax:qwen3:8b', false],
    ['local:ollama:', false],
    ['local:%ZZ:qwen3', false],
    ['', false],
    [NO_LOCAL_MODEL, false],
    ['claude-opus-5-5', false],
    [null, false],
  ])('%s -> %s', (modelId, expected) => {
    expect(isComputerOllamaModel(modelId)).toBe(expected);
  });
});

describe('useLocalContextLink', () => {
  it('links to Settings when the model has no context size of its own', async () => {
    show('local:ollama:qwen3:8b');
    expect(seen).toBeNull();
    await settle();
    expect(seen).toBe('settings');
  });

  it("names the model's own size, fixed or auto, when the Models screen sets one", async () => {
    getModelSettings.mockResolvedValue({ context: { mode: 'auto' } });
    show('local:ollama:qwen3:8b');
    await settle();
    expect(seen).toBe('model');
  });

  it('does not suggest a setting when it cannot read the model override', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const failure = new Error('ipc');
    getModelSettings.mockRejectedValue(failure);
    show('local:ollama:qwen3:8b');
    await settle();
    expect(seen).toBeNull();
    expect(warning).toHaveBeenCalledWith('Could not read the local model context setting', failure);
  });

  it('refreshes an open stop row when the model context override changes', async () => {
    show('local:ollama:qwen3:8b');
    await settle();
    expect(seen).toBe('settings');

    getModelSettings.mockResolvedValue({ context: { mode: 'auto' } });
    await act(async () => announceModelsChanged?.());
    expect(seen).toBe('model');

    getModelSettings.mockResolvedValue(null);
    await act(async () => announceModelsChanged?.());
    expect(seen).toBe('settings');
  });

  it('never asks for a saved server, a cloud model or no model', async () => {
    for (const modelId of ['local:srv-abc:qwen3:8b', 'claude-opus-5-5', null]) {
      show(modelId);
      await settle();
      expect(seen).toBeNull();
    }
    expect(getModelSettings).not.toHaveBeenCalled();
  });

  it("never shows one model's answer for another", async () => {
    getModelSettings.mockImplementation(async id =>
      id === 'local:ollama:a' ? { context: { mode: 'fixed', tokens: 4096 } } : null
    );
    show('local:ollama:a');
    await settle();
    expect(seen).toBe('model');
    show('local:ollama:b');
    expect(seen).toBeNull();
    await settle();
    expect(seen).toBe('settings');
  });
});
