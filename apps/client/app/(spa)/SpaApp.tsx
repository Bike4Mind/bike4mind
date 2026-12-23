'use client';

import './zodJitless';
import { ClientProviders } from '@client/app/providers';
import { TanStackRouterProvider } from '@client/app/components/TanStackRouterProvider';
import { router } from '@client/app/router';

// The whole client app, loaded only in the browser through SpaShell.
export default function SpaApp() {
  return (
    <ClientProviders history={router.history}>
      <TanStackRouterProvider />
    </ClientProviders>
  );
}
