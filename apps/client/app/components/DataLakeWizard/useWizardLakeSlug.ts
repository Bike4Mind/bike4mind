import { useEffect } from 'react';
import { isValidDataLakeSlug, slugifyDataLakeName, submittedTagPrefix } from '@bike4mind/common';
import { useDataLakeWizardStore } from '@client/app/stores/useDataLakeWizardStore';
import { activeOrgId, useDataLakeSlugPreview } from '@client/app/hooks/data/dataLakes';
import { canReuseRecoverableLake } from '@client/app/hooks/data/dataLakeUploadPipeline';
import { useDebounceValue } from '@client/app/hooks/useDebouncedValue';

/**
 * The slug the wizard displays, shared by the source step (where the name is typed) and the
 * Config summary so the two never disagree. Append mode reuses the target lake's real slug
 * (which may be disambiguated, e.g. "niche-2"). Create mode asks the server, because a lake
 * (even a deleted one) already holding the slug pushes the new one to "-1"; slugify is only the
 * fallback while that loads or if it fails. A retry that will restore the lake a failed attempt
 * archived (same rule as resolveCreateModeLake) keeps that lake's slug.
 */
export function useWizardLakeSlug(): string {
  const config = useDataLakeWizardStore(s => s.config);
  const targetLake = useDataLakeWizardStore(s => s.targetLake);
  const recoverableLake = useDataLakeWizardStore(s => s.recoverableLake);
  const reusedLake = canReuseRecoverableLake(
    recoverableLake,
    submittedTagPrefix(config.tagPrefix),
    activeOrgId(),
    !!config.platformLake
  )
    ? recoverableLake
    : null;
  // The topic flow creates the lake itself; once it has, its slug is fixed and a preview would collide with it.
  const createdSlug = useDataLakeWizardStore(s => s.topicProgress.lakeSlug);

  // Debounced so typing on the source step doesn't query per keystroke. Until it catches up the
  // preview belongs to an older name, so it is ignored in favor of the local slugify.
  const { debouncedValue: debouncedName, setValue: setDebounceName } = useDebounceValue(config.name);
  useEffect(() => setDebounceName(config.name), [config.name, setDebounceName]);
  // A name that cannot form a slug only earns a 400 from the server; the source step blocks it anyway.
  // No tagPrefix: the slug half of the answer doesn't depend on it, and useWizardIdentityPreview
  // sends none either while the prefix is auto-derived, so the two share the query.
  const slugPreview = useDataLakeSlugPreview(
    debouncedName,
    undefined,
    !targetLake && !reusedLake && !createdSlug && isValidDataLakeSlug(debouncedName)
  );
  const settledPreview = debouncedName === config.name ? slugPreview.data?.slug : undefined;

  if (targetLake) return targetLake.slug;
  if (createdSlug) return createdSlug;
  return reusedLake?.slug ?? settledPreview ?? slugifyDataLakeName(config.name);
}
