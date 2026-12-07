// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAmbientGlowPreference } from '../ambientGlow';
import { AmbientGlowPrompt } from './AmbientGlowPrompt';

const recordAmbientGlowChoice = vi.fn(async () => undefined);
let container: HTMLDivElement;
let root: Root;

function renderPrompt() {
  act(() => root.render(<AmbientGlowPrompt />));
}

const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe('AmbientGlowPrompt', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal('b4m', { appearance: { recordAmbientGlowChoice } });
    useAmbientGlowPreference.setState({ enabled: true, promptSeen: false });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    recordAmbientGlowChoice.mockClear();
    vi.unstubAllGlobals();
  });

  it('turns the glow off, retires itself and reports the choice', () => {
    renderPrompt();
    act(() => byTestId('ambient-glow-prompt-turn-off')?.click());

    expect(useAmbientGlowPreference.getState()).toMatchObject({ enabled: false, promptSeen: true });
    expect(recordAmbientGlowChoice).toHaveBeenCalledWith({ enabled: false, source: 'prompt' });
    expect(byTestId('ambient-glow-prompt')).toBeNull();
  });

  it('keeps the glow on Keep', () => {
    renderPrompt();
    act(() => byTestId('ambient-glow-prompt-keep')?.click());

    expect(useAmbientGlowPreference.getState()).toMatchObject({ enabled: true, promptSeen: true });
    expect(recordAmbientGlowChoice).toHaveBeenCalledWith({ enabled: true, source: 'prompt' });
  });

  it('counts the X as keeping the glow, reported apart from an explicit keep', () => {
    renderPrompt();
    act(() => byTestId('ambient-glow-prompt-dismiss')?.click());

    expect(useAmbientGlowPreference.getState()).toMatchObject({ enabled: true, promptSeen: true });
    expect(recordAmbientGlowChoice).toHaveBeenCalledWith({ enabled: true, source: 'prompt_dismissed' });
  });

  it('stays away once answered, including after a change in Settings', () => {
    useAmbientGlowPreference.getState().choose(false, 'settings');
    renderPrompt();
    expect(byTestId('ambient-glow-prompt')).toBeNull();
  });
});
