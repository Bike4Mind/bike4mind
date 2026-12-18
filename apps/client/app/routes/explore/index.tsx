import React, { useCallback } from 'react';
import { getRouteApi } from '@tanstack/react-router';
import { ExplorePage } from '@client/app/components/explore/ExplorePage';
import { compactExploreSearch, type ExploreSearch } from '@client/app/components/explore/exploreSearch';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';

const routeApi = getRouteApi('/layout/explore');

const ExploreRoutePage: React.FC = () => {
  useDocumentTitle('Explore');
  const search = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  // Tabs, periods and tags push history so Back steps through them; typing in search replaces it.
  const onSearchChange = useCallback(
    (next: ExploreSearch, options: { replace?: boolean } = {}) =>
      void navigate({ search: compactExploreSearch(next), replace: options.replace ?? false }),
    [navigate]
  );
  return <ExplorePage search={search} onSearchChange={onSearchChange} />;
};

export default ExploreRoutePage;
