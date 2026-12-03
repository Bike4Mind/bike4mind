import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TutorialStep } from '@bike4mind/common';
import type { TutorialStepProps } from '../types';

const { llm, config } = vi.hoisted(() => {
  type State = { tools: string[]; toolMode: string; model: string };
  const initial = (): State => ({ tools: [], toolMode: 'smart', model: 'model-a' });
  let state: State = initial();
  const listeners = new Set<() => void>();
  return {
    llm: {
      getState: () => state,
      setState: (patch: Partial<State>) => {
        state = { ...state, ...patch };
        listeners.forEach(listener => listener());
      },
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      reset: (patch: Partial<State> = {}) => {
        state = { ...initial(), ...patch };
        listeners.clear();
      },
    },
    config: {
      availability: undefined as Record<string, boolean> | undefined,
      modelInfo: undefined as { id: string; supportsTools: boolean }[] | undefined,
      modelInfoFailed: false,
    },
  };
});

const defaultModels = () => [{ id: 'model-a', supportsTools: true }];

vi.mock('@client/app/hooks/data/settings', () => ({
  useConfig: () => ({ data: { toolAvailability: config.availability } }),
}));
vi.mock('@client/app/hooks/data/useModelInfo', () => ({
  useModelInfo: () => ({ data: config.modelInfo, isError: config.modelInfoFailed }),
}));
vi.mock('@client/app/contexts/LLMContext', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useLLM: Object.assign(
      (selector: (state: ReturnType<typeof llm.getState>) => unknown) =>
        useSyncExternalStore(llm.subscribe, () => selector(llm.getState())),
      llm
    ),
  };
});

import { ToolToggleStep } from './ToolToggleStep';

const STEP: TutorialStep = {
  id: 'turn-on',
  type: 'tool-toggle',
  body: 'Turn on Deep Research.',
  params: { tool: 'deep_research' },
};

function renderStep(step: TutorialStep = STEP) {
  const props = {
    step,
    sessionId: 's1',
    quests: [],
    complete: vi.fn(),
    advance: vi.fn(),
    setAnchor: vi.fn(),
    markDone: vi.fn(),
    sheetFileId: vi.fn(),
  } satisfies TutorialStepProps;
  const view = render(<ToolToggleStep {...props} />);
  return { ...props, ...view, props };
}

const setup = () => {
  llm.reset();
  config.availability = undefined;
  config.modelInfo = defaultModels();
  config.modelInfoFailed = false;
};
beforeEach(setup);

describe('ToolToggleStep', () => {
  it('waits for the toggle, without completing on its own', () => {
    const { complete, markDone } = renderStep();
    expect(screen.getByTestId('tutorial-step-next')).toBeDisabled();
    expect(markDone).toHaveBeenLastCalledWith(false);
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not hold Next back when the tool cannot be toggled for lack of a provider key', () => {
    config.availability = { deep_research: false };
    const { complete } = renderStep();
    fireEvent.click(screen.getByTestId('tutorial-step-next'));
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('does not hold Next back in Fast mode, where the tools panel disables every tool', () => {
    llm.reset({ toolMode: 'fast' });
    renderStep();
    expect(screen.getByTestId('tutorial-step-next')).toBeEnabled();
  });

  it('does not hold Next back for a model without tool support', () => {
    config.modelInfo = [{ id: 'model-a', supportsTools: false }];
    renderStep();
    expect(screen.getByTestId('tutorial-step-next')).toBeEnabled();
  });

  it('keeps Next held back while model info has not loaded', () => {
    config.modelInfo = undefined;
    renderStep();
    expect(screen.getByTestId('tutorial-step-next')).toBeDisabled();
  });

  it('does not hold Next back when the model list failed to load, and completes on Next', () => {
    config.modelInfo = undefined;
    config.modelInfoFailed = true;
    const { complete } = renderStep();
    expect(screen.getByTestId('tutorial-step-next')).toBeEnabled();
    fireEvent.click(screen.getByTestId('tutorial-step-next'));
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('never enables Next while the model list is loading, then opens it once the load fails', () => {
    config.modelInfo = undefined;
    const { rerender, props } = renderStep();
    expect(screen.getByTestId('tutorial-step-next')).toBeDisabled();
    config.modelInfoFailed = true;
    rerender(<ToolToggleStep {...props} />);
    expect(screen.getByTestId('tutorial-step-next')).toBeEnabled();
  });

  it('keeps Next held back when a refetch failed but the loaded model info is still there', () => {
    config.modelInfoFailed = true;
    renderStep();
    expect(screen.getByTestId('tutorial-step-next')).toBeDisabled();
  });

  it('enables Next once the tool is on, and completes on Next', () => {
    const { complete, markDone } = renderStep();
    act(() => llm.setState({ tools: ['deep_research'] }));
    expect(markDone).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByTestId('tutorial-step-next'));
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('puts back a tool it found off when the step ends', () => {
    const { unmount } = renderStep();
    act(() => llm.setState({ tools: ['web_search', 'deep_research'] }));
    unmount();
    expect(llm.getState().tools).toEqual(['web_search']);
  });

  it('puts the tool back on a reload or tab close, which run no effect cleanup', () => {
    renderStep();
    act(() => llm.setState({ tools: ['web_search', 'deep_research'] }));
    act(() => window.dispatchEvent(new Event('pagehide')));
    expect(llm.getState().tools).toEqual(['web_search']);
  });

  it('leaves a tool that was already on', () => {
    llm.reset({ tools: ['deep_research'] });
    const { unmount } = renderStep();
    act(() => window.dispatchEvent(new Event('pagehide')));
    unmount();
    expect(llm.getState().tools).toEqual(['deep_research']);
  });

  it('renders nothing for a step with no tool param', () => {
    renderStep({ ...STEP, params: undefined });
    expect(screen.queryByTestId('tutorial-step-next')).toBeNull();
  });

  it('renders nothing for a tool id that is not a core tool', () => {
    renderStep({ ...STEP, params: { tool: 'deep_reserach' } });
    expect(screen.queryByTestId('tutorial-step-next')).toBeNull();
  });
});
