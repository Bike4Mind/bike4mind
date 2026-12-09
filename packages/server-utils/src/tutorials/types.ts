import type { TutorialStep, TutorialTrack, TutorialTurn } from '@bike4mind/common';

export interface TutorialModuleIntro {
  id: string;
  title: string;
  pitch: string;
  openingPrompt: string;
  /** `retired` lists names this sheet shipped under before, whose tagged copies are removed. */
  sheet?: { name: string; csv: string; retired?: readonly string[] };
  /** A sample image the walk shows the learner finding again, seeded as one of their generations. */
  media?: TutorialMedia;
}

/** The sample media types a module may seed, with the extension each is stored under. */
export const TUTORIAL_MEDIA_EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
export type TutorialMediaType = keyof typeof TUTORIAL_MEDIA_EXTENSIONS;

/**
 * A small, plainly made-up image that lands in every learner's files when the walk starts or resumes. It is tagged
 * as a generated image so it lists with their generations, but carries no generation record: nothing claims a
 * provider or model made it. `retired` lists names it shipped under before, whose tagged copies are removed.
 */
export interface TutorialMedia {
  name: string;
  mimeType: TutorialMediaType;
  /** The file's bytes, base64, kept in code so they ship in the server bundle. */
  base64: string;
  retired?: readonly string[];
}

export type { TutorialTurn };

/** A recorded canvas, seeded when `turn` lands. The document is the owner's shape, opaque here. */
export interface TutorialCanvas {
  turn: number;
  label: string;
  addedIds: string[];
  doc: unknown;
}

/** A module as the server plays it: the intro plus the recorded quests. Turn 0 is the opening quest. */
export interface TutorialModule extends TutorialModuleIntro {
  /**
   * Bump when an edit would misplace or invalidate a saved step id, or changes the transcript so a saved
   * position no longer replays correctly, so it falls back to the start.
   */
  version: number;
  /** Moved only by a runtime override that changes structure, so a running walk restarts. 0 without one. */
  revision: number;
  enabled: boolean;
  /** Stable ids, never indexes, so editing a module does not misplace a saved position. */
  steps: TutorialStep[];
  transcript: TutorialTurn[];
  canvas?: TutorialCanvas;
  /** Passed through to the page untouched. */
  canvasSolve?: { nodeId: string; turn: number };
  /** Made by an admin rather than shipped in code. */
  created?: boolean;
  /** The picker group, stamped from the owner's registry entry. */
  track?: TutorialTrack;
}

/** A module as the repo ships it: the steps before any closing steps, and the recorded turns. */
export interface RepoTutorial {
  intro: TutorialModuleIntro;
  version: number;
  enabled: boolean;
  steps: readonly TutorialStep[];
  transcript: readonly TutorialTurn[];
  canvas?: TutorialCanvas;
  canvasSolve?: { nodeId: string; turn: number };
}
