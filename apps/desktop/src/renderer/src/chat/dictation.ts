import { DICTATION_MAX_SECONDS } from '@shared/dictation';
import type { ComposerEdit } from './composerMarkdown';

/** What stopped a dictation. The first three ask the user to do something; the last two are the service's. */
export type DictationProblem =
  'permission-denied' | 'no-microphone' | 'nothing-heard' | 'transcription-failed' | 'no-credits';

export type DictationPlatform = 'mac' | 'windows' | 'other';

/** The timer turns to the warning color for this long before the recording ends by itself. */
export const DICTATION_WARNING_SECONDS = 30;

export function formatElapsed(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

export function nearDictationCap(seconds: number): boolean {
  return seconds >= DICTATION_MAX_SECONDS - DICTATION_WARNING_SECONDS;
}

export function dictationProblemColor(problem: DictationProblem): 'warning' | 'danger' {
  return problem === 'transcription-failed' || problem === 'no-credits' ? 'danger' : 'warning';
}

export function dictationProblemText(problem: DictationProblem, platform: DictationPlatform): string {
  switch (problem) {
    case 'permission-denied':
      if (platform === 'mac') {
        return "Bike4Mind can't use your microphone. Allow it in System Settings > Privacy & Security > Microphone.";
      }
      if (platform === 'windows') {
        return "Bike4Mind can't use your microphone. Allow it in Settings > Privacy & security > Microphone.";
      }
      return "Bike4Mind can't use your microphone. Allow it in your system's privacy settings.";
    case 'no-microphone':
      return 'No microphone found.';
    case 'nothing-heard':
      return "Didn't catch anything. Try again.";
    case 'transcription-failed':
      return "Couldn't transcribe that recording.";
    case 'no-credits':
      return 'Not enough credits to transcribe.';
  }
}

/** The label of the button that opens the OS page, where there is one. */
export function dictationSettingsLabel(platform: DictationPlatform): string | null {
  if (platform === 'mac') return 'Open System Settings';
  if (platform === 'windows') return 'Open Settings';
  return null;
}

/**
 * Put a transcript where the caret is, replacing a selection. A space goes in front when the
 * caret follows text, so dictating twice in a row does not run the sentences together.
 */
export function dictationEdit(draft: string, start: number, end: number, transcript: string): ComposerEdit {
  const text = transcript.trim();
  const needsSpace = start > 0 && !/\s/.test(draft.charAt(start - 1));
  const insert = (needsSpace ? ' ' : '') + text;
  const caret = start + insert.length;
  return { start, end, insert, selectionStart: caret, selectionEnd: caret };
}
