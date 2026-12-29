import { canAccessTavern } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { premiumRoutes } from '@client/app/premium-generated/premiumRoutes.generated';
import { useEntitlements } from './entitlements';

// /tavern is a codegen-mounted premium route; builds without it (open core) must hide every launch point.
const tavernRouteExists = premiumRoutes.some(route => route.path.startsWith('/tavern'));

/**
 * Whether to show the Tavern's launch points: admins, developers, or anyone holding `tavern:pro`. Admins,
 * developers and `tavern` tag holders resolve from user state, so their entry never appears a beat late.
 * The server decides with `userCanAccessTavern`.
 */
export function useTavernAccess(): boolean {
  const currentUser = useUser(s => s.currentUser);
  const syncGranted = canAccessTavern(currentUser);
  const { data: entitlements } = useEntitlements({ enabled: tavernRouteExists && !syncGranted });
  return tavernRouteExists && (syncGranted || (entitlements ?? []).includes('tavern:pro'));
}
