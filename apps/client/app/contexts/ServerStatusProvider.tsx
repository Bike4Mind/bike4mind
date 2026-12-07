import { ServerStatusEnum } from '@bike4mind/common';
import { isPublicStatusPath } from '@bike4mind/common/status';
import B4MComingSoonPage from '@client/app/components/b4m/ComingSoon';
import MaintenanceComingSoonPage from '@client/app/components/common/MaintenanceComingSoonPage';
import { useUser } from '@client/app/contexts/UserContext';
import React, { ReactNode, useSyncExternalStore } from 'react';
import { useServerStatus } from '../hooks/data/settings';

/** The slice of the router's history the gate reads, so client-side navigation re-evaluates it. */
export interface PathnameSource {
  location: { pathname: string };
  subscribe(listener: () => void): () => void;
}

const noSubscribe = () => () => {};
const windowPathname = () => (typeof window !== 'undefined' ? window.location.pathname : '');

export const ServerStatusProvider: React.FC<{ children: ReactNode; history?: PathnameSource }> = ({
  children,
  history,
}) => {
  const { data } = useServerStatus();
  const { serverStatus } = data || {};

  // Safely get admin status - handle unauthenticated users
  const isAdmin = useUser(s => s.isAdmin ?? false);

  // ServerStatusProvider is rendered above the router, so the router passes its history in; without it
  // the gate reads window.location once per render.
  const pathname = useSyncExternalStore(
    history ? history.subscribe : noSubscribe,
    history ? () => history.location.pathname : windowPathname,
    () => ''
  );
  const isEmergencyRoute = pathname === '/admin-emergency';
  // Public status pages stay open in maintenance and offline, so the page that reports an outage is
  // reachable during one.
  const isGateExempt = isEmergencyRoute || isPublicStatusPath(pathname);

  let content;

  // EMERGENCY BYPASS: Always allow /admin-emergency route regardless of maintenance mode
  if (isGateExempt) {
    if (isEmergencyRoute) console.log('🚨 Emergency route detected - bypassing maintenance mode check');
    content = children;
  } else if ((serverStatus === ServerStatusEnum.Maintenance || serverStatus === ServerStatusEnum.Offline) && !isAdmin) {
    // Non-admins get the maintenance screen for `maintenance` and the coming-soon waitlist page for
    // `offline`: MaintenanceComingSoonPage falls through to customComingSoonContent for any status but
    // maintenance.
    const comingSoonContent = <B4MComingSoonPage />;
    content = <MaintenanceComingSoonPage customComingSoonContent={comingSoonContent} serverStatus={serverStatus} />;
  } else {
    content = children;
  }

  return <>{content}</>;
};
