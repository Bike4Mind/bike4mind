import React, { useCallback } from 'react';
import { getRouteApi } from '@tanstack/react-router';
import { Box, CircularProgress } from '@mui/joy';
import NotFound from '@client/app/components/NotFound';
import { ExplorePage } from '@client/app/components/explore/ExplorePage';
import {
  compactExploreSearch,
  EXPLORE_ROUTE_ID,
  type ExploreSearch,
} from '@client/app/components/explore/exploreSearch';
import { useExploreVisitor } from '@client/app/components/explore/exploreVisitor';
import { useDocumentTitle } from '@client/app/hooks/useDocumentTitle';
import { useExploreEnabled } from '@client/app/hooks/useExploreEnabled';
import { useUser } from '@client/app/contexts/UserContext';
import { useMarkExploreVisited } from '@client/app/stores/useExploreVisited';

const routeApi = getRouteApi(EXPLORE_ROUTE_ID);

function useExploreUrl() {
  const search = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  // Tabs, periods and tags push history so Back steps through them; typing in search replaces it.
  const onSearchChange = useCallback(
    (next: ExploreSearch, options: { replace?: boolean } = {}) =>
      void navigate({ search: compactExploreSearch(next), replace: options.replace ?? false }),
    [navigate]
  );
  return { search, onSearchChange };
}

const SignedInExplore: React.FC = () => {
  // The side nav hides Explore until it is switched on; admins can still open it here to seed it.
  const { ready, available } = useExploreEnabled();
  // Clears the sidenav's NEW chip, whichever way the user arrived.
  const userId = useUser(state => state.currentUser?.id);
  useMarkExploreVisited(available && userId ? String(userId) : undefined);
  const url = useExploreUrl();
  if (!ready) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }} data-testid="explore-route-loading">
        <CircularProgress size="sm" />
      </Box>
    );
  }
  if (!available) return <NotFound />;
  return <ExplorePage {...url} />;
};

// Signed out there are no admin settings to read: the public list itself says whether Explore is open.
const SignedOutExplore: React.FC = () => <ExplorePage {...useExploreUrl()} />;

const ExploreRoutePage: React.FC = () => {
  useDocumentTitle('Explore');
  return useExploreVisitor() ? <SignedOutExplore /> : <SignedInExplore />;
};

export default ExploreRoutePage;
