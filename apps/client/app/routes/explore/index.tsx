import React, { useCallback } from 'react';
import { getRouteApi } from '@tanstack/react-router';
import { Box, CircularProgress } from '@mui/joy';
import NotFound from '@client/app/components/NotFound';
import { ExplorePage } from '@client/app/components/explore/ExplorePage';
import { compactExploreSearch, type ExploreSearch } from '@client/app/components/explore/exploreSearch';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';
import { useUser } from '@client/app/contexts/UserContext';
import { useMarkExploreVisited } from '@client/app/stores/useExploreVisited';

const routeApi = getRouteApi('/layout/explore');

const ExploreRoutePage: React.FC = () => {
  useDocumentTitle('Explore');
  const { ready, enabled } = useExploreEnabled();
  // Clears the sidenav's NEW chip, whichever way the user arrived.
  const userId = useUser(state => state.currentUser?.id);
  useMarkExploreVisited(enabled && userId ? String(userId) : undefined);
  const search = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  // Tabs, periods and tags push history so Back steps through them; typing in search replaces it.
  const onSearchChange = useCallback(
    (next: ExploreSearch, options: { replace?: boolean } = {}) =>
      void navigate({ search: compactExploreSearch(next), replace: options.replace ?? false }),
    [navigate]
  );
  if (!ready) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }} data-testid="explore-route-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }
  if (!enabled) return <NotFound />;
  return <ExplorePage search={search} onSearchChange={onSearchChange} />;
};

export default ExploreRoutePage;
