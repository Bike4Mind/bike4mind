import type { TutorialStep } from '@bike4mind/common';

export const DEEP_RESEARCH_PROMPT = 'Compare solar and wind power for a small town. What should its council weigh up?';

// The toggle is put back off when its step ends (ToolToggleStep), so nothing after it may say Deep Research is on.
// The run itself is the recorded turn: no job starts and no credits are spent.
export const DEEP_RESEARCH_STEPS: TutorialStep[] = [
  {
    id: 'deep-research-toggle',
    type: 'tool-toggle',
    anchor: 'session-tools-dropdown-toggle',
    placement: 'above',
    // A phone has no tools button to anchor on (Tools sits under +), so the card docks above the composer instead.
    avoid: '[data-testid="session-bottom-container"]',
    params: { tool: 'deep_research' },
    title: 'Turn on Deep Research',
    body: 'Open the tools menu (on a phone: + then Tools) and switch on Deep Research. It reads sources and writes a report. Close the menu, then press Next.',
  },
  {
    id: 'deep-research-ask',
    type: 'prompt',
    turn: 0,
    prompt: DEEP_RESEARCH_PROMPT,
    anchor: 'send-message-btn',
    anchorScope: '[data-testid="session-bottom-container"]',
    placement: 'above',
    title: 'Ask a big question',
    body: 'A question that needs several sources is waiting in the message box. Press Send. This walk uses a recorded run, so nothing is spent.',
  },
  {
    id: 'deep-research-read',
    type: 'point',
    anchor: 'deep-research-panel',
    placement: 'above',
    title: 'Follow the research',
    body: 'This panel shows the searches and the sources it read. The report with its conclusions follows in the reply below.',
  },
  {
    id: 'deep-research-done',
    type: 'bridge',
    title: 'Use it for questions with many sides',
    body: 'A real run takes a few minutes and uses more credits than a normal chat. Turn Deep Research on from the tools menu when a question needs it.',
    action: 'Done',
  },
];
