/**
 * The one-time "Library is now part of Files" note and rail tooltip line. Only a profile that
 * already had a saved place (`b4m.chat.places`, see rail/places.ts) when this version first ran
 * is shown it, so `initFilesIntro` must run before the shell writes its place memory.
 */
export interface FilesIntro {
  eligible: boolean;
  visits: number;
  dismissed: boolean;
}

const STORAGE_KEY = 'b4m.chat.filesIntro';
const PLACES_KEY = 'b4m.chat.places';

/** Visits to the Files place that still show the note. */
export const FILES_INTRO_VISITS = 3;

const NEVER: FilesIntro = { eligible: false, visits: 0, dismissed: true };

function write(intro: FilesIntro): FilesIntro {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(intro));
  } catch {
    // Storage blocked: the note shows for this run at most.
  }
  return intro;
}

export function initFilesIntro(): FilesIntro {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return NEVER;
      const { eligible, visits, dismissed } = parsed as Record<string, unknown>;
      return {
        eligible: eligible === true,
        visits: typeof visits === 'number' && Number.isFinite(visits) ? visits : FILES_INTRO_VISITS + 1,
        dismissed: dismissed === true,
      };
    }
    return write({ eligible: window.localStorage.getItem(PLACES_KEY) !== null, visits: 0, dismissed: false });
  } catch {
    // Unreadable storage could not tell an old profile from a new one, so never show it.
    return NEVER;
  }
}

export const filesIntroVisible = (intro: FilesIntro) =>
  intro.eligible && !intro.dismissed && intro.visits <= FILES_INTRO_VISITS;

export const recordFilesVisit = (intro: FilesIntro): FilesIntro =>
  filesIntroVisible(intro) ? write({ ...intro, visits: intro.visits + 1 }) : intro;

export const dismissFilesIntro = (intro: FilesIntro): FilesIntro =>
  intro.dismissed ? intro : write({ ...intro, dismissed: true });
