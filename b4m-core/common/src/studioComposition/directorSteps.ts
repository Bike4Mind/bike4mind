import { z } from 'zod';

/**
 * The Direct steps a user can turn off for a production. Storyboard, images and the timeline always run, since the
 * rest depends on them. An unset step is on. Stored on the production so every director tool call enforces it
 * (production tools in @bike4mind/services), whichever turn or session runs it.
 */
export const DIRECTOR_OPTIONAL_STEPS = ['clips', 'voiceover', 'music', 'soundEffects', 'captions'] as const;
export type DirectorOptionalStep = (typeof DIRECTOR_OPTIONAL_STEPS)[number];

export const DirectorStepsSchema = z.object({
  clips: z.boolean().optional(),
  voiceover: z.boolean().optional(),
  music: z.boolean().optional(),
  soundEffects: z.boolean().optional(),
  captions: z.boolean().optional(),
});
export type DirectorSteps = z.infer<typeof DirectorStepsSchema>;

export const directorStepOn = (steps: DirectorSteps | undefined, step: DirectorOptionalStep): boolean =>
  steps?.[step] !== false;

/** Every optional step spelled out, so a stored value never depends on what "unset" means. */
export const normalizeDirectorSteps = (steps: DirectorSteps | undefined): Required<DirectorSteps> =>
  Object.fromEntries(
    DIRECTOR_OPTIONAL_STEPS.map(step => [step, directorStepOn(steps, step)])
  ) as Required<DirectorSteps>;

export const sameDirectorSteps = (a: DirectorSteps | undefined, b: DirectorSteps | undefined): boolean =>
  DIRECTOR_OPTIONAL_STEPS.every(step => directorStepOn(a, step) === directorStepOn(b, step));
