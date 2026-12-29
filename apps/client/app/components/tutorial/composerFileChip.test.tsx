import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import type { TutorialStep } from '@bike4mind/common';
import { getThemeConfig } from '@client/app/utils/themes';
import { FIRST_STEPS_STEPS } from '@bike4mind/server-utils/tutorials/modules/first-steps/steps';
import { GROUNDED_ANSWERS_STEPS } from '@bike4mind/server-utils/tutorials/modules/grounded-answers/steps';
import { CoachMark, type Rect } from './CoachMark';

// The steps that ask about a file just added: the "1 file" chip on the status line above the composer is
// the only sign it is attached, so the card must leave it in view.
const askFile = FIRST_STEPS_STEPS.find(step => step.id === 'first-steps-ask-file')!;
const groundedAsk = GROUNDED_ANSWERS_STEPS.find(step => step.id === 'grounded-answers-ask')!;

const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom });
const overlaps = (a: Rect, b: Rect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const appTheme = extendTheme({ ...getThemeConfig() });

const boxes = new Map<string, Rect>();
const realWidth = window.innerWidth;
const realHeight = window.innerHeight;

afterEach(() => {
  vi.restoreAllMocks();
  boxes.clear();
  // Deleted, not reassigned: the real one lives on Element.prototype, and a copy left here would hide later files' stubs of it.
  Reflect.deleteProperty(HTMLElement.prototype, 'getBoundingClientRect');
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: realWidth });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: realHeight });
});

const layout = (width: number, height: number, rects: Record<string, Rect>) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  for (const [testId, r] of Object.entries(rects)) boxes.set(testId, r);
  // Measured in the same pass as the anchor, so a phone card never claims an edge before it sees the answer.
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    callback(0);
    return 0;
  });
  HTMLElement.prototype.getBoundingClientRect = vi.fn(function (this: HTMLElement) {
    const r = boxes.get(this.getAttribute('data-testid') ?? '') ?? rect(0, 0, 0, 0);
    return { ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r };
  });
};

// The page as SessionBottom lays it out: the status line, with the file chip, sits above the composer box.
const renderStep = (step: TutorialStep) =>
  render(
    <CssVarsProvider theme={appTheme}>
      <div data-testid="virtuoso-item-list">
        <div>
          <div data-testid="ai-response-root-container">The answer</div>
        </div>
      </div>
      <div data-testid="session-bottom">
        <button data-testid="session-files-btn">1 file</button>
        <div data-testid="session-bottom-container">
          <button data-testid="send-message-btn">Send</button>
        </div>
      </div>
      <CoachMark
        stepKey={step.id}
        body={step.body}
        anchor={step.anchor}
        anchorScope={step.anchorScope}
        placement={step.placement}
        avoid={step.avoid}
        onLeave={() => undefined}
      />
    </CssVarsProvider>
  );

const cardRect = (width: number, height: number): Rect => {
  const { left, top } = getComputedStyle(screen.getByTestId('tutorial-coach-card'));
  return rect(parseFloat(left), parseFloat(top), parseFloat(left) + width, parseFloat(top) + height);
};

// About 1500 px wide with the sidebar closed, as the bug was found: the answer fills the chat over the composer,
// so no side of it is clear and the card settles above it, slid off the answer.
const DESKTOP = {
  'ai-response-root-container': rect(275, 40, 1225, 628),
  'session-bottom': rect(275, 636, 1225, 792),
  'session-files-btn': rect(275, 646, 395, 674),
  'session-bottom-container': rect(275, 682, 1225, 792),
  'send-message-btn': rect(1180, 740, 1214, 774),
  'tutorial-coach-card': rect(0, 0, 340, 190),
};

// A phone with a short answer, where the full-width card docks just above its target.
const PHONE = {
  'ai-response-root-container': rect(0, 60, 480, 300),
  'session-bottom': rect(0, 648, 480, 900),
  'session-files-btn': rect(8, 652, 100, 688),
  'session-bottom-container': rect(0, 692, 480, 900),
  'send-message-btn': rect(430, 840, 470, 880),
  'tutorial-coach-card': rect(0, 0, 448, 220),
};

describe.each([
  ['First steps, step 4', askFile],
  ['Answers from your files, step 2', groundedAsk],
])('%s', (_, step) => {
  it('leaves the notebook file chip uncovered on a desktop', async () => {
    layout(1500, 800, DESKTOP);
    renderStep(step);
    await waitFor(() => expect(getComputedStyle(screen.getByTestId('tutorial-coach-card')).top).toMatch(/px$/));
    const placed = cardRect(340, 190);
    expect(overlaps(placed, DESKTOP['session-files-btn'])).toBe(false);
    expect(overlaps(placed, DESKTOP['send-message-btn'])).toBe(false);
  });

  it('leaves the notebook file chip uncovered on a phone', async () => {
    layout(480, 900, PHONE);
    renderStep(step);
    await waitFor(() => expect(getComputedStyle(screen.getByTestId('tutorial-coach-card')).top).toMatch(/px$/));
    const placed = cardRect(448, 220);
    expect(overlaps(placed, PHONE['session-files-btn'])).toBe(false);
    expect(overlaps(placed, PHONE['send-message-btn'])).toBe(false);
  });
});
