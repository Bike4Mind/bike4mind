// Core's own tutorials wired to the shared library: its models, content, service and access rule.
import type { TutorialRequest } from './routes/types';
import { isFullAdmin, type TutorialTrack } from '@bike4mind/common';
import type { EntitlementUser } from '../entitlements/index';
import { coreTutorialDepsFor } from './coreDeps';
import { coreModels } from './coreModels';
import { coreKnownSelectors } from './coreDraftProfile';
import { CORE_TUTORIAL_CONTENT } from './content';
import { CORE_TUTORIAL_SETTING } from './settingName';
import { tutorialContent } from './effectiveModules';
import type { FieldMap } from './overrides';
import { CORE_TUTORIALS, byCoreTutorialRank, resolveCoreTutorial } from './registry';
import type { TutorialSummary } from './routes/index';
import { tutorialService } from './service';
import {
  coreTutorialAvailable,
  coreTutorialVisibleTo,
  filterCoreTutorialsVisibleTo,
  type UsableModelCheck,
} from './visibility';
import type { TutorialModule } from './types';
import editableFields from './editableFields.json';

export { CORE_TUTORIAL_SETTING };

export { coreModels };
export { coreKnownSelectors };
export const coreOverridePolicy = { editable: editableFields as FieldMap };

export const coreContent = tutorialContent({
  models: coreModels,
  repo: CORE_TUTORIAL_CONTENT,
  policy: coreOverridePolicy,
  validator: { known: coreKnownSelectors },
});

export const isCoreAdmin = (req: TutorialRequest) => isFullAdmin(req.user);

/**
 * The service over what this user may run: content that core's registry names, that is switched on there, and
 * that the user may see, on a product surface available to them. Everything else is absent, so it answers exactly
 * like an id nobody ever heard of. Without `usableModel`, a tutorial that requires a usable model is never available.
 */
export async function coreServiceFor(
  req: TutorialRequest,
  options: { usableModel?: UsableModelCheck | 'unchecked' } = {}
) {
  const usableModel = options.usableModel ?? (async () => false);
  const seen = await filterCoreTutorialsVisibleTo(req.user!, CORE_TUTORIALS);
  const available = await Promise.all(seen.map(t => coreTutorialAvailable(t.requires, { req, usableModel })));
  const visible = new Set(seen.filter((_, i) => available[i]).map(t => t.id));
  const { modules } = await coreContent.resolve();
  return tutorialService({
    modules: [
      ...modules
        .filter(m => visible.has(m.id) && resolveCoreTutorial(m.id)?.enabled)
        .map(m => withTrack(m, resolveCoreTutorial(m.id)?.track))
        .sort(byCoreTutorialRank),
      ...(await coreDraftModules(req.user!)),
    ],
    models: coreModels,
    deps: coreTutorialDepsFor(req),
  });
}

const withTrack = (module: TutorialModule, track: TutorialTrack | undefined): TutorialModule =>
  track ? { ...module, track } : module;

/** Core drafts a learner may run: servable, and visible to this user. */
export async function coreDraftModules(user: EntitlementUser): Promise<TutorialModule[]> {
  // Loaded here: coreDrafts imports this file for the models and selectors it shares.
  const { coreDraftStore } = await import('./coreDrafts');
  const drafts = await coreDraftStore.servable();
  const visible = await Promise.all(
    drafts.map(({ row }) => !!row.visibility && coreTutorialVisibleTo(user, row.visibility))
  );
  return drafts.filter((_, i) => visible[i]).map(({ module }) => module);
}

// Reports the registry's own switch, not what a learner can run: `requires` is a separate axis, applied in coreServiceFor.
export async function coreSummary(): Promise<TutorialSummary[]> {
  const { modules } = coreContent.effectiveTutorials(await coreContent.readOverrides());
  return CORE_TUTORIALS.map(t => ({
    id: t.id,
    title: t.title,
    enabled: t.enabled && !!modules.find(m => m.id === t.id)?.enabled,
  }));
}
