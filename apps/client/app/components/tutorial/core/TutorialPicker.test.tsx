import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { buttonClasses } from '@mui/joy/Button';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { TutorialProgressEntry, TutorialRunModule } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { COACH_ABOVE_SELECTOR } from '../coachCover';
import { TutorialPicker, type TutorialPickerProps } from './TutorialPicker';
import { useTutorialPicker } from './tutorialPickerStore';

const appTheme = extendTheme({ ...getThemeConfig() });

const tutorial = (id: string, track?: TutorialRunModule['track']): TutorialRunModule => ({
  id,
  title: `Title ${id}`,
  pitch: `Pitch ${id}`,
  version: 1,
  revision: 0,
  enabled: true,
  steps: [{ id: `${id}-a`, type: 'point', body: 'a' }],
  ...(track && { track }),
});

const saved = (status: TutorialProgressEntry['status'], stepId: string): TutorialProgressEntry => ({
  status,
  stepId,
  sessionId: 's1',
  moduleVersion: 1,
});

function renderPicker(props: Partial<TutorialPickerProps> = {}) {
  const handlers = { onStart: vi.fn(), onResume: vi.fn(), onClose: vi.fn() };
  render(
    <CssVarsProvider theme={appTheme}>
      <TutorialPicker
        open
        modules={[tutorial('new', 'basics'), tutorial('going', 'basics'), tutorial('done', 'different')]}
        progress={{ going: saved('left', 'going-a'), done: saved('finished', 'done-a') }}
        {...handlers}
        {...props}
      />
    </CssVarsProvider>
  );
  return handlers;
}

afterEach(() => {
  useTutorialPicker.setState({ launching: false });
});

const ACTIONS = [
  'tutorial-picker-start-new',
  'tutorial-picker-resume-going',
  'tutorial-picker-restart-going',
  'tutorial-picker-start-done',
];

describe('TutorialPicker', () => {
  it('marks its root as drawn above the coach card, so the card stays under it', () => {
    renderPicker();
    expect(screen.getByTestId('tutorial-picker').closest(COACH_ABOVE_SELECTOR)).not.toBeNull();
  });

  it('groups the tutorials by track and shows where the user stands in each', () => {
    renderPicker();
    const basics = screen.getByTestId('tutorial-picker-group-basics');
    expect(within(basics).getByText('The basics')).toBeInTheDocument();
    expect(within(basics).getByTestId('tutorial-picker-row-new')).toBeInTheDocument();
    expect(within(basics).getByTestId('tutorial-picker-row-going')).toBeInTheDocument();
    expect(within(screen.getByTestId('tutorial-picker-group-different')).getByText('Title done')).toBeInTheDocument();
    expect(screen.getByTestId('tutorial-picker-status-new')).toHaveTextContent('Not started');
    expect(screen.getByTestId('tutorial-picker-status-going')).toHaveTextContent('In progress');
    expect(screen.getByTestId('tutorial-picker-status-done')).toHaveTextContent('Finished');
  });

  it('starts a new tutorial, resumes or restarts one in progress, and replays a finished one', () => {
    const { onStart, onResume } = renderPicker();
    fireEvent.click(screen.getByTestId('tutorial-picker-start-new'));
    expect(onStart).toHaveBeenLastCalledWith('new');
    fireEvent.click(screen.getByTestId('tutorial-picker-resume-going'));
    expect(onResume).toHaveBeenCalledWith('going');
    fireEvent.click(screen.getByTestId('tutorial-picker-restart-going'));
    expect(onStart).toHaveBeenLastCalledWith('going');
    expect(screen.getByTestId('tutorial-picker-start-done')).toHaveTextContent('Replay');
    fireEvent.click(screen.getByTestId('tutorial-picker-start-done'));
    expect(onStart).toHaveBeenLastCalledWith('done');
  });

  it('says so when there is nothing to take', () => {
    renderPicker({ modules: [], progress: {} });
    expect(screen.getByTestId('tutorial-picker-empty')).toBeInTheDocument();
  });

  describe('while a launch is pending', () => {
    // The launcher raises `launching` from inside the click, so the handlers do the same.
    const launchOnClick = () => vi.fn(() => useTutorialPicker.getState().setLaunching(true));
    const isLoading = (testId: string) => screen.getByTestId(testId).classList.contains(buttonClasses.loading);

    it.each([
      ['resume', 'tutorial-picker-resume-going', 'onResume'],
      ['start over', 'tutorial-picker-restart-going', 'onStart'],
      ['start', 'tutorial-picker-start-new', 'onStart'],
      ['replay', 'tutorial-picker-start-done', 'onStart'],
    ] as const)('shows %s as loading and disables the other actions', (_name, clicked, handler) => {
      const handlers = { onStart: launchOnClick(), onResume: launchOnClick() };
      renderPicker(handlers);
      ACTIONS.forEach(id => expect(screen.getByTestId(id)).toBeEnabled());
      fireEvent.click(screen.getByTestId(clicked));
      expect(handlers[handler]).toHaveBeenCalledTimes(1);
      expect(isLoading(clicked)).toBe(true);
      expect(screen.getByTestId(clicked)).toHaveAttribute('aria-busy', 'true');
      ACTIONS.filter(id => id !== clicked).forEach(id => {
        expect(screen.getByTestId(id)).toBeDisabled();
        expect(isLoading(id)).toBe(false);
      });
    });

    it('ignores a second click while the launch is pending', () => {
      const onStart = launchOnClick();
      const onResume = launchOnClick();
      renderPicker({ onStart, onResume });
      fireEvent.click(screen.getByTestId('tutorial-picker-resume-going'));
      fireEvent.click(screen.getByTestId('tutorial-picker-resume-going'));
      fireEvent.click(screen.getByTestId('tutorial-picker-restart-going'));
      fireEvent.click(screen.getByTestId('tutorial-picker-start-new'));
      expect(onResume).toHaveBeenCalledTimes(1);
      expect(onStart).not.toHaveBeenCalled();
    });

    it('puts every action back when the launch ends', () => {
      renderPicker({ onStart: launchOnClick(), onResume: launchOnClick() });
      fireEvent.click(screen.getByTestId('tutorial-picker-resume-going'));
      act(() => useTutorialPicker.getState().setLaunching(false));
      ACTIONS.forEach(id => {
        expect(screen.getByTestId(id)).toBeEnabled();
        expect(isLoading(id)).toBe(false);
      });
      // A later launch from elsewhere must not light up the button pressed before.
      act(() => useTutorialPicker.getState().setLaunching(true));
      ACTIONS.forEach(id => expect(isLoading(id)).toBe(false));
    });

    it('disables every action, with none loading, for a launch the picker did not begin', () => {
      renderPicker();
      act(() => useTutorialPicker.getState().setLaunching(true));
      ACTIONS.forEach(id => {
        expect(screen.getByTestId(id)).toBeDisabled();
        expect(isLoading(id)).toBe(false);
      });
    });
  });
});
