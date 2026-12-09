import { createHostClient } from '@shared/hostClient';

export { createHostClient } from '@shared/hostClient';
export type { HostClient, HostNotificationListener, HostSessionRef } from '@shared/hostClient';

export const hostClient = createHostClient(() => window.b4m.host);
