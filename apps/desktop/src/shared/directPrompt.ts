import { STUDIO_COMPOSITION_LIMITS, type StudioCompositionResponse } from '@bike4mind/common';

/**
 * The first message of a Direct run, as the web Direct launch builds it (useDirectLaunch.ts and DirectButton.tsx in
 * apps/client/app/components/Studio/productions); keep the wording in sync.
 */

export const DIRECT_BRIEF_MAX_LENGTH = STUDIO_COMPOSITION_LIMITS.briefSummaryMaxLength;
const SESSION_NAME_BRIEF_LENGTH = 40;

type DirectComposition = Pick<StudioCompositionResponse, 'id' | 'brief' | 'brandKit' | 'shots' | 'template'>;
type DirectedShot = DirectComposition['shots'][number];

export const directSessionTitle = (brief: string): string =>
  `Direct: ${brief.trim().slice(0, SESSION_NAME_BRIEF_LENGTH)}`;

const sameBrief = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

const isAuthoredShot = (shot: DirectedShot): boolean =>
  Boolean(shot.prompt?.trim() || shot.voiceLine?.trim() || (shot.fileIds?.length ?? 0) > 0);

function productLines(composition: DirectComposition, picked: string | undefined): string[] {
  if (composition.template === 'short_film') return [];
  if (picked) return [`Product photo (Files id): ${picked}`];
  const [onFile] = composition.brandKit.productFileIds;
  return onFile ? [`Product photo: already in the brand kit (${onFile}); every shot uses it.`] : [];
}

function characterLines(composition: DirectComposition): string[] {
  const { characters } = composition.brandKit;
  return characters.length > 0
    ? [
        `Saved characters: ${characters.map(character => character.name).join(', ')}. Name the ones who appear in ` +
          "a shot in that shot's characters.",
      ]
    : [];
}

function redirectLines(composition: DirectComposition, brief: string, directedBrief: string): string[] {
  const piece = composition.template === 'short_film' ? 'film' : 'ad';
  const shotCount = composition.shots.filter(isAuthoredShot).length;
  return shotCount > 0 && !sameBrief(brief, directedBrief)
    ? [
        `It already has ${shotCount} shot${shotCount === 1 ? '' : 's'} from an earlier brief. This brief replaces ` +
          `that ${piece}: write a new storyboard for it with production_storyboard, passing rewriteLines: true and ` +
          'replace: true and no keep. That applies to this message only; on every later message keep each shot ' +
          'the user does not ask to change.',
      ]
    : [];
}

export function buildDirectPrompt(
  composition: DirectComposition,
  brief: string,
  productFileId?: string,
  /** What the last run was directed from; the saved summary already holds the new text. */
  directedBrief = composition.brief.summary ?? ''
): string {
  const trimmed = brief.trim();
  return [
    `Direct this production: ${trimmed}`,
    `Production id: ${composition.id}`,
    'On every turn, change it only through the production tools, and report only what their results show.',
    ...productLines(composition, productFileId),
    ...characterLines(composition),
    ...redirectLines(composition, trimmed, directedBrief),
  ].join('\n');
}
