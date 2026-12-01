import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TutorialStep } from '@bike4mind/common';
import type { TutorialStepProps } from '../types';

const { llm } = vi.hoisted(() => {
  type State = { tools: string[] };
  let state: State = { tools: [] };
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
      reset: (tools: string[] = []) => {
        state = { tools };
        listeners.clear();
      },
    },
  };
});

const { config } = vi.hoisted(() => ({ config: { availability: undefined as Record<string, boolean> | undefined } }));
vi.mock('@client/app/hooks/data/settings', () => ({
  useConfig: () => ({ data: { toolAvailability: config.availability } }),
}));

vi.mock('@client/app/contexts/LLMContext', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useLLM: Object.assign(
      (selector: (state: { tools: string[] }) => unknown) =>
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
  return { ...props, ...view };
}

afterEach(() => {
  llm.reset();
  config.availability = undefined;
});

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

  it('leaves a tool that was already on', () => {
    llm.reset(['deep_research']);
    const { unmount } = renderStep();
    unmount();
    expect(llm.getState().tools).toEqual(['deep_research']);
  });

  it('renders nothing for a step with no tool param', () => {
    renderStep({ ...STEP, params: undefined });
    expect(screen.queryByTestId('tutorial-step-next')).toBeNull();
  });
});
