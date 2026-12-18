import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentModeCue } from './agentMode';
import type { TutorialStepProps } from './types';

const cueState = vi.hoisted(() => ({ cue: null as AgentModeCue | null }));
vi.mock('./agentMode', () => ({ useAgentModeCue: () => cueState.cue }));
vi.mock('@client/app/contexts/SessionsContext', () => ({ useWorkBenchFiles: () => [] }));
const composer = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    chatInputValue: '',
    setDraft: (() => undefined) as (sessionId: string, value: string) => void,
    setChatInputValue: (value: string) => {
      state.chatInputValue = value;
      listeners.forEach(listener => listener());
    },
    requestFocus: () => undefined,
    clearDraft: (() => undefined) as (sessionId: string) => void,
  };
  return { state, listeners };
});
vi.mock('@client/app/hooks/useChatInput', () => ({
  useChatInput: {
    getState: () => composer.state,
    subscribe: (listener: () => void) => {
      composer.listeners.add(listener);
      return () => composer.listeners.delete(listener);
    },
  },
}));

import { getThemeConfig } from '@client/app/utils/themes';
import { AttachStep, PointStep, PromptStep } from './genericSteps';

const renderPrompt = (setAnchor: TutorialStepProps['setAnchor']) =>
  render(
    <PromptStep
      {...({
        step: { id: 'send', type: 'prompt', turn: 1, prompt: 'Send this', anchor: 'send-message-btn' },
        sessionId: 's1',
        quests: [],
        complete: vi.fn(),
        setAnchor,
      } as unknown as TutorialStepProps)}
    />
  );

describe('PromptStep', () => {
  beforeEach(() => {
    cueState.cue = null;
  });

  it('searches the whole page for a cue control, outside the step scope', () => {
    cueState.cue = { anchor: 'attach-menu-agent-mode-switch', hint: 'Turn agent mode off' };
    const setAnchor = vi.fn();
    renderPrompt(setAnchor);
    expect(setAnchor).toHaveBeenLastCalledWith('attach-menu-agent-mode-switch', { scope: undefined });
    expect('scope' in setAnchor.mock.lastCall![1]).toBe(true);
  });

  it('keeps the step anchor and its scope with no cue', () => {
    const setAnchor = vi.fn();
    renderPrompt(setAnchor);
    expect(setAnchor).toHaveBeenLastCalledWith(undefined, undefined);
  });
});

describe('PromptStep once its turn is sent', () => {
  const PROMPT = 'Send this';
  const renderSent = () =>
    render(
      <PromptStep
        {...({
          step: { id: 'send', type: 'prompt', turn: 0, prompt: PROMPT },
          sessionId: 's1',
          quests: [{ id: 'q1', prompt: PROMPT, status: 'running' }],
          complete: vi.fn(),
          setAnchor: vi.fn(),
        } as unknown as TutorialStepProps)}
      />
    );

  beforeEach(() => {
    cueState.cue = null;
    composer.listeners.clear();
    composer.state.chatInputValue = '';
    composer.state.clearDraft = vi.fn();
  });

  it('empties the composer and its saved draft when it still holds the sent prompt', () => {
    composer.state.chatInputValue = 'send  THIS';
    renderSent();
    expect(composer.state.chatInputValue).toBe('');
    expect(composer.state.clearDraft).toHaveBeenCalledWith('s1');
  });

  it('empties it again when a draft restore puts the sent prompt back', () => {
    renderSent();
    act(() => composer.state.setChatInputValue(PROMPT));
    expect(composer.state.chatInputValue).toBe('');
  });

  it('leaves text the user typed', () => {
    renderSent();
    act(() => composer.state.setChatInputValue('my own question'));
    expect(composer.state.chatInputValue).toBe('my own question');
    expect(composer.state.clearDraft).not.toHaveBeenCalled();
  });

  it('stops watching once the step is gone', () => {
    const { unmount } = renderSent();
    unmount();
    expect(composer.listeners.size).toBe(0);
  });
});

describe('PromptStep when its send failed', () => {
  const PROMPT = 'Send this';
  const renderFailed = () =>
    render(
      <PromptStep
        {...({
          step: { id: 'send', type: 'prompt', turn: 0, prompt: PROMPT },
          sessionId: 's1',
          // How the client settles a refused send: an error bubble with no recorded reply.
          quests: [{ id: 'optimistic-quest-s1', prompt: PROMPT, status: 'done', _optimistic: true }],
          complete: vi.fn(),
          setAnchor: vi.fn(),
        } as unknown as TutorialStepProps)}
      />
    );

  beforeEach(() => {
    cueState.cue = null;
    composer.listeners.clear();
    composer.state.chatInputValue = '';
    composer.state.clearDraft = vi.fn();
  });

  it('says so and offers the prompt again instead of waiting for an answer', () => {
    renderFailed();
    expect(screen.queryByTestId('tutorial-step-waiting')).toBeNull();
    expect(screen.getByTestId('tutorial-step-failed')).toBeTruthy();
    fireEvent.click(screen.getByTestId('tutorial-step-paste'));
    expect(composer.state.chatInputValue).toBe(PROMPT);
  });

  it('leaves the pasted prompt in the composer', () => {
    renderFailed();
    act(() => composer.state.setChatInputValue(PROMPT));
    expect(composer.state.chatInputValue).toBe(PROMPT);
    expect(composer.state.clearDraft).not.toHaveBeenCalled();
  });
});

describe('AttachStep', () => {
  // Core's testids, written out rather than read from BULK_FILE_ACTIONS, so dropping or misspelling one fails.
  const CORE_BULK_ACTIONS = [
    'file-browser-delete-btn',
    'file-browser-share-btn',
    'file-browser-tag-menu-btn',
    'file-browser-lake-menu-btn',
    'file-browser-select-all-btn',
  ];
  const renderAttach = (sheetFileId: () => Promise<string> = () => new Promise<string>(() => undefined)) =>
    render(
      <AttachStep
        {...({
          step: { id: 'attach', type: 'attach', anchor: 'attach-files-btn', params: { fileName: 'sheet.csv' } },
          sessionId: 's1',
          quests: [],
          complete: vi.fn(),
          setAnchor: vi.fn(),
          sheetFileId,
        } as unknown as TutorialStepProps)}
      />
    );
  const mountTestid = (testid: string, parent: HTMLElement = document.body) => {
    const el = document.createElement('button');
    el.setAttribute('data-testid', testid);
    parent.appendChild(el);
    return el;
  };
  const hidden = (el: HTMLElement) => getComputedStyle(el).display === 'none';

  let dialog: HTMLElement;
  let actions: HTMLElement[] = [];
  beforeEach(() => {
    dialog = mountTestid('file-browser-dialog');
    actions = CORE_BULK_ACTIONS.map(testid => mountTestid(testid, dialog));
  });
  afterEach(() => {
    dialog.remove();
    document.querySelectorAll('[data-testid="tutorial-coach-pill"]').forEach(el => el.remove());
  });

  it('hides every bulk file action in the attach dialog while it is mounted, and leaves Add alone', () => {
    const add = mountTestid('file-browser-add-files-btn', dialog);
    renderAttach();
    expect(actions.filter(hidden)).toHaveLength(CORE_BULK_ACTIONS.length);
    expect(hidden(add)).toBe(false);
  });

  it('leaves the bulk actions of a file browser outside the attach dialog alone', () => {
    const elsewhere = mountTestid('file-browser-delete-btn');
    renderAttach();
    expect(hidden(elsewhere)).toBe(false);
    elsewhere.remove();
  });

  it('still hides them when the sheet lookup fails', async () => {
    renderAttach(() => Promise.reject(new Error('503')));
    await screen.findByTestId('tutorial-attach-retry');
    expect(actions.every(hidden)).toBe(true);
  });

  it('brings them back once the step unmounts, as it does on the next step or on leaving', () => {
    const { unmount } = renderAttach();
    unmount();
    expect(actions.some(hidden)).toBe(false);
  });

  it('brings them back while the card is tucked into its step pill', () => {
    renderAttach();
    const pill = mountTestid('tutorial-coach-pill');
    expect(actions.some(hidden)).toBe(false);
    pill.remove();
    expect(actions.every(hidden)).toBe(true);
  });
});

describe('PointStep once the dialog holding Next back closes', () => {
  const appTheme = extendTheme({ ...getThemeConfig() });
  const nextStep = { id: 'files', type: 'point', anchor: 'files-btn' };
  let dialog: HTMLElement;

  const add = (html: string, parent: HTMLElement = document.body) => {
    const host = document.createElement('div');
    host.innerHTML = html;
    const el = host.firstElementChild as HTMLElement;
    parent.appendChild(el);
    return el;
  };
  const renderPoint = (container?: HTMLElement) =>
    render(
      <CssVarsProvider theme={appTheme}>
        <PointStep
          {...({
            step: { id: 'name', type: 'point', body: 'Name it.' },
            next: nextStep,
            sessionId: 's1',
            quests: [],
            complete: vi.fn(),
            setAnchor: vi.fn(),
          } as unknown as TutorialStepProps)}
        />
      </CssVarsProvider>,
      container ? { container } : undefined
    );
  const nextBtn = () => screen.getByTestId('tutorial-step-next');
  const closeDialog = async () => {
    act(() => dialog.remove());
    await waitFor(() => expect(nextBtn()).not.toBeDisabled());
    await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
  };

  beforeEach(() => {
    dialog = add('<div role="dialog" aria-modal="true" data-testid="create-project-modal-dialog"></div>');
  });
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('takes focus from the heading the page focused after its route changed', async () => {
    const heading = add('<h1 tabindex="-1" data-testid="page-heading">New project</h1>');
    renderPoint();
    expect(nextBtn()).toBeDisabled();
    // As the notebook layout does: one frame after the route change, focus on <body> moves to the heading.
    act(() => {
      dialog.remove();
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) heading.focus();
      });
    });
    await waitFor(() => expect(nextBtn()).toHaveFocus());
  });

  it('takes focus from the body', async () => {
    renderPoint();
    expect(document.activeElement).toBe(document.body);
    await closeDialog();
    expect(nextBtn()).toHaveFocus();
  });

  it('takes focus from the coach card itself', async () => {
    const card = add('<div role="dialog" tabindex="-1" data-testid="tutorial-coach-card"></div>');
    renderPoint(card);
    act(() => card.focus());
    await closeDialog();
    expect(nextBtn()).toHaveFocus();
  });

  it('leaves focus on a control the user tabbed to', async () => {
    const control = add('<button type="button" data-testid="page-control-btn">Rename</button>');
    renderPoint();
    act(() => control.focus());
    await closeDialog();
    expect(control).toHaveFocus();
  });

  it('leaves focus on a custom control in the tab order', async () => {
    const control = add('<div role="button" tabindex="0" data-testid="page-control-btn">Rename</div>');
    renderPoint();
    act(() => control.focus());
    await closeDialog();
    expect(control).toHaveFocus();
  });

  it('leaves focus on a control kept out of the tab order that the user clicked', async () => {
    const control = add('<button type="button" tabindex="-1" data-testid="page-control-btn">Rename</button>');
    renderPoint();
    act(() => control.focus());
    await closeDialog();
    expect(control).toHaveFocus();
  });

  it('leaves focus parked on a dialog the next step works in', async () => {
    renderPoint();
    const nested = add('<div role="dialog" aria-modal="true" tabindex="-1" data-testid="files-dialog"></div>');
    add('<button type="button" data-testid="files-btn">Files</button>', nested);
    act(() => nested.focus());
    await waitFor(() => expect(nextBtn()).not.toBeDisabled());
    await act(() => new Promise(resolve => requestAnimationFrame(() => resolve(undefined))));
    expect(nested).toHaveFocus();
  });
});

describe('PointStep reached by a route change', () => {
  const appTheme = extendTheme({ ...getThemeConfig() });
  const steps = {
    name: { id: 'name', type: 'point', body: 'Name it.' },
    files: { id: 'files', type: 'point', anchor: 'files-btn', body: 'Add a file.' },
    pick: { id: 'pick', type: 'point', anchor: 'pick-btn', body: 'Pick the file.' },
  };

  const add = (html: string) => {
    const host = document.createElement('div');
    host.innerHTML = html;
    const el = host.firstElementChild as HTMLElement;
    document.body.appendChild(el);
    return el;
  };
  const point = (step: 'name' | 'files') => (
    <CssVarsProvider theme={appTheme}>
      <PointStep
        key={step}
        {...({
          step: steps[step],
          next: step === 'name' ? steps.files : steps.pick,
          sessionId: 's1',
          quests: [],
          complete: vi.fn(),
          setAnchor: vi.fn(),
        } as unknown as TutorialStepProps)}
      />
    </CssVarsProvider>
  );
  const nextBtn = () => screen.getByTestId('tutorial-step-next');
  // As the notebook layout does after the path changes: focus left on <body> moves to the page's heading. Measured
  // on a preview at about 27 ms after the next step mounted.
  const layoutFocusesHeading = (heading: HTMLElement, ms = 27) =>
    setTimeout(() => {
      if (document.activeElement === document.body) heading.focus();
    }, ms);
  const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 60)));

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('takes focus from the heading the layout focuses after the next step mounts', async () => {
    const dialog = add('<div role="dialog" aria-modal="true" data-testid="create-project-modal-dialog"></div>');
    const heading = add('<h1 tabindex="-1" data-testid="route-heading">Website refresh</h1>');
    const { rerender } = render(point('name'));
    expect(nextBtn()).toBeDisabled();
    act(() => {
      dialog.remove();
      rerender(point('files'));
      layoutFocusesHeading(heading);
    });
    expect(nextBtn()).not.toBeDisabled();
    expect(document.activeElement).toBe(document.body);
    await waitFor(() => expect(nextBtn()).toHaveFocus());
  });

  it('takes focus from the heading the layout focused before the next step mounted', () => {
    const heading = add('<h1 tabindex="-1" data-testid="route-heading">Website refresh</h1>');
    act(() => heading.focus());
    render(point('files'));
    expect(nextBtn()).toHaveFocus();
  });

  it('leaves focus on a field the user is in when the step mounts', async () => {
    const heading = add('<h1 tabindex="-1" data-testid="route-heading">Website refresh</h1>');
    const field = add('<input data-testid="page-name-input" />');
    act(() => field.focus());
    render(point('files'));
    act(() => {
      layoutFocusesHeading(heading);
    });
    await settle();
    expect(field).toHaveFocus();
  });

  it('leaves focus on a control the user moves to while the page settles', async () => {
    const control = add('<button type="button" data-testid="page-control-btn">Rename</button>');
    render(point('files'));
    act(() => control.focus());
    await settle();
    expect(control).toHaveFocus();
  });

  it('leaves focus on the page the user clicked into while the page settles', async () => {
    const main = add('<main tabindex="-1" data-testid="page-main"><p>Some text</p></main>');
    render(point('files'));
    act(() => {
      fireEvent.pointerDown(main.firstElementChild as HTMLElement);
      main.focus();
    });
    await settle();
    expect(main).toHaveFocus();
  });

  it('leaves focus on a menu row the user arrows to while the page settles', async () => {
    const menu = add('<ul role="menu"><li role="menuitem" tabindex="-1" data-testid="menu-row">Settings</li></ul>');
    const row = menu.firstElementChild as HTMLElement;
    render(point('files'));
    act(() => {
      fireEvent.keyDown(menu, { key: 'ArrowDown' });
      row.focus();
    });
    await settle();
    expect(row).toHaveFocus();
  });

  it('leaves the body alone on a step that mounts without a route change', async () => {
    render(point('files'));
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it('leaves a heading focused once the page has settled', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const heading = add('<h1 tabindex="-1" data-testid="route-heading">Projects</h1>');
    render(point('files'));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => heading.focus());
    expect(heading).toHaveFocus();
  });
});
