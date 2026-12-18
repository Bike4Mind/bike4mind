import { useCallback } from 'react';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import LakePage from '@client/app/components/DataLakeWizard/lakePage/LakePage';
import {
  withoutDigest,
  withoutSettings,
  withTab,
  type LakePageTab,
} from '@client/app/components/DataLakeWizard/lakePage/lakePageSearch';

const ROUTE_ID = '/layout/lakes/$lakeId';

const LakePageRoute = () => {
  const { lakeId } = useParams({ from: ROUTE_ID });
  const { tab, settings, digest } = useSearch({ from: ROUTE_ID });
  const navigate = useNavigate({ from: '/lakes/$lakeId' });
  // Replace, so flipping tabs does not stack history entries for Back to walk through.
  const setTab = useCallback(
    (next: LakePageTab) => navigate({ search: prev => withTab(prev, next), replace: true }),
    [navigate]
  );
  const clearSettings = useCallback(
    () => navigate({ search: prev => withoutSettings(prev), replace: true }),
    [navigate]
  );
  const clearDigest = useCallback(() => navigate({ search: prev => withoutDigest(prev), replace: true }), [navigate]);
  return (
    <LakePage
      key={lakeId}
      lakeId={lakeId}
      tab={tab}
      onTabChange={setTab}
      settings={settings}
      onSettingsClose={clearSettings}
      digest={digest}
      onDigestHandled={clearDigest}
    />
  );
};

export default LakePageRoute;
