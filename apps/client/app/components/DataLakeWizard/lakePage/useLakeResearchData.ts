import { useDataLakeResearchConfigs, useDataLakeResearchRuns } from '@client/app/hooks/data/dataLakes';

/**
 * A lake's research configurations and runs, shared by the Proposals and Research panels (a
 * proposal card shows which site list its host is on). Manage-only routes, so a reader never
 * fetches them; `active` keeps them unread until a tab that shows them is open. `runsActive`
 * widens only the runs read, for a surface that watches for a run in flight on any tab.
 */
export function useLakeResearchData({
  lakeId,
  canManage,
  active,
  runsActive = active,
}: {
  lakeId: string | null;
  canManage: boolean;
  active: boolean;
  runsActive?: boolean;
}) {
  const researchConfigs = useDataLakeResearchConfigs(lakeId, { enabled: canManage && active });
  const researchRuns = useDataLakeResearchRuns(lakeId, { enabled: canManage && runsActive });
  return { researchConfigs, researchRuns };
}

export type LakeResearchData = ReturnType<typeof useLakeResearchData>;
