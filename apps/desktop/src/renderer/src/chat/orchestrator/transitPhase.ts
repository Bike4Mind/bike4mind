import type { AgentState } from '@shared/agentState';

/** The stops of the Transit line, in travel order. */
export const TRANSIT_STOPS = ['waiting', 'planning', 'working', 'reviewing', 'done'] as const;
export type TransitStop = (typeof TRANSIT_STOPS)[number];

/** Where an agent sits: a stop on the line, or off it when the run ended without finishing. */
export type TransitPhase = TransitStop | 'off-line';

export const TRANSIT_STOP_LABEL: Record<TransitStop, string> = {
  waiting: 'Waiting',
  planning: 'Planning',
  working: 'Working',
  reviewing: 'Reviewing',
  done: 'Done',
};

// Activity text is activityLabel's present tense ("Running pnpm test", "Editing a.ts"), or a phase label.
// "Running an agent:" (Task) and "Running a script in the page" are not shell commands.
const SHELL_ACTIVITY = /^(running|starting in the background:)\s+(?!an agent:|a script in the page)(.*)$/i;
// Matched only against a shell command, never a file path: "Editing check.ts" is editing, not verifying.
const VERIFY_COMMAND = /\b(test|tests|vitest|jest|lint|typecheck|tsc|check|verify)\b/i;
const PLANNING = /^(thinking|planning)\b/i;
const WORKING =
  /^(editing|writing|reading|running|searching|patching|exploring|starting in the background|preparing|recalling|saving|sending|messaging|listing|checking background output|suggesting|updating|withdrawing|archiving|renaming|deleting)\b/i;

/**
 * The stop an agent belongs at, from its state and the one-line activity the snapshot carries (the
 * only signal a view has). Only a working agent is read from its text; a working agent whose text is
 * missing or not recognised stays at Waiting rather than guessing a phase.
 */
export function transitPhase(state: AgentState, activity?: string): TransitPhase {
  switch (state) {
    case 'done':
      return 'done';
    case 'failed':
    case 'paused':
    case 'stopped':
      return 'off-line';
    case 'needs-you':
    case 'waiting':
    case 'idle':
      return 'waiting';
    case 'working': {
      const text = activity?.trim() ?? '';
      const shell = SHELL_ACTIVITY.exec(text);
      if (shell && VERIFY_COMMAND.test(shell[2])) return 'reviewing';
      if (PLANNING.test(text)) return 'planning';
      if (WORKING.test(text)) return 'working';
      return 'waiting';
    }
  }
}
