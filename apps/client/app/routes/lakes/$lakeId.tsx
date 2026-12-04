import { useCallback } from 'react';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import LakePage from '@client/app/components/DataLakeWizard/lakePage/LakePage';
import type { LakePageTab } from '@client/app/components/DataLakeWizard/lakePage/lakePageSearch';

const ROUTE_ID = '/layout/lakes/$lakeId';

const LakePageRoute = () => {
  const { lakeId } = useParams({ from: ROUTE_ID });
  const { tab } = useSearch({ from: ROUTE_ID });
  const navigate = useNavigate({ from: '/lakes/$lakeId' });
  // Replace, so flipping tabs does not stack history entries for Back to walk through.
  const setTab = useCallback((next: LakePageTab) => navigate({ search: { tab: next }, replace: true }), [navigate]);
  return <LakePage key={lakeId} lakeId={lakeId} tab={tab} onTabChange={setTab} />;
};

export default LakePageRoute;
