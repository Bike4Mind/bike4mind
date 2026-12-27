import { protocol, type CustomScheme } from 'electron';
import { INSTALLED_APP_PRIVILEGED_SCHEME } from './apps/appProtocol';
import { ARTIFACT_PRIVILEGED_SCHEME } from './chat/artifacts/sandboxProtocol';
import { MEDIA_PRIVILEGED_SCHEME } from './chat/media/protocol';
import { MODEL_PRIVILEGED_SCHEME } from './chat/model3d/engineProtocol';
import { PRODUCTION_MEDIA_PRIVILEGED_SCHEME } from './chat/productions/productionMediaProtocol';
import { SKIN_PRIVILEGED_SCHEME } from './mods/skinProtocol';
import { TOWN_PRIVILEGED_SCHEME } from './town/townProtocol';

export const PRIVILEGED_SCHEMES: readonly CustomScheme[] = [
  MEDIA_PRIVILEGED_SCHEME,
  ARTIFACT_PRIVILEGED_SCHEME,
  MODEL_PRIVILEGED_SCHEME,
  SKIN_PRIVILEGED_SCHEME,
  INSTALLED_APP_PRIVILEGED_SCHEME,
  PRODUCTION_MEDIA_PRIVILEGED_SCHEME,
  TOWN_PRIVILEGED_SCHEME,
];

/**
 * Declare every custom scheme in ONE call, before `whenReady`. Electron keeps only the last
 * call's secure/fetch/CORS lists for the renderer, so a second call silently strips those
 * privileges from every scheme declared earlier. A new scheme joins PRIVILEGED_SCHEMES.
 */
export function registerPrivilegedSchemes(): void {
  protocol.registerSchemesAsPrivileged([...PRIVILEGED_SCHEMES]);
}
