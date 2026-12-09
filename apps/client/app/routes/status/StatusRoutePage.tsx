import { useMemo } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useTheme } from '@mui/joy/styles';
import { StatusPage, type StatusNavigation, type StatusRoute } from '@bike4mind/status-ui';
import '@bike4mind/status-ui/styles.css';
import { statusDataSource } from '@client/app/components/status/statusData';
import { statusPermalinkBase } from './statusSite';

const dataSource = statusDataSource();

const hrefFor = (route: StatusRoute): string =>
  route.name === 'history'
    ? '/status/history'
    : route.name === 'incident'
      ? `/status/incidents/${route.id}`
      : route.name === 'product'
        ? `/status/products/${route.slug}`
        : '/status';

/** The public status page, rendered bare (no app chrome, no sign-in) from /api/status. */
export default function StatusRoutePage({ route }: { route: StatusRoute }) {
  const mode = useTheme().palette.mode;
  const navigate = useNavigate();
  const navigation = useMemo<StatusNavigation>(
    () => ({
      hrefFor,
      onNavigate: next => void navigate({ to: hrefFor(next) }),
    }),
    [navigate]
  );
  const permalinkBase = useMemo(() => statusPermalinkBase(window.location.origin), []);
  return (
    <StatusPage
      dataSource={dataSource}
      route={route}
      navigation={navigation}
      mode={mode}
      permalinkBase={permalinkBase}
    />
  );
}
