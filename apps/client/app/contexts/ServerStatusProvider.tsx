import { ServerStatusEnum } from '@bike4mind/common';
import { isPublicStatusPath } from '@bike4mind/common/status';
import B4MComingSoonPage from '@client/app/components/b4m/ComingSoon';
import MaintenanceComingSoonPage from '@client/app/components/common/MaintenanceComingSoonPage';
import { useUser } from '@client/app/contexts/UserContext';
import React, { ReactNode } from 'react';
import { usePathnameSource, type PathnameSource } from '@client/app/hooks/usePathnameSource';
import { useServerStatus } from '../hooks/data/settings';

export type { PathnameSource };

export const ServerStatusProvider: React.FC<{ children: ReactNode; history?: PathnameSource }> = ({
  children,
  history,
}) => {
  const { data } = useServerStatus();
  const { serverStatus } = data || {};

  // Safely get admin status - handle unauthenticated users
  const isAdmin = useUser(s => s.isAdmin ?? false);

  // ServerStatusProvider is rendered above the router, so the router passes its history in.
  const pathname = usePathnameSource(history);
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
