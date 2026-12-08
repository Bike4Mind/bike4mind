import { useEffect, useMemo, useState } from 'react';
import { StatusPage, createFetchDataSource, type StatusNavigation, type StatusRoute } from '@bike4mind/status-ui';
import { DATA_BASE, hrefFor, routeFor } from './route';

const dataSource = createFetchDataSource({ baseUrl: DATA_BASE, hosted: true });

export function App() {
  const [route, setRoute] = useState<StatusRoute>(() => routeFor(window.location.pathname));

  useEffect(() => {
    const onPop = () => setRoute(routeFor(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigation = useMemo<StatusNavigation>(
    () => ({
      hrefFor,
      onNavigate: next => {
        window.history.pushState(null, '', hrefFor(next));
        setRoute(next);
        window.scrollTo(0, 0);
      },
    }),
    []
  );

  return (
    <StatusPage dataSource={dataSource} route={route} navigation={navigation} permalinkBase={window.location.origin} />
  );
}
