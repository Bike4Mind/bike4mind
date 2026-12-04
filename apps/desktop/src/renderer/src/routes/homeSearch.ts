import { isPlace } from '../chat/rail/places';
import type { LaunchRequest, LaunchScreen } from '../chat/rail/launchPlace';

const isLaunchScreen = (value: unknown): value is LaunchScreen => value === 'customize' || value === 'models';

/** The index route's search, a LaunchRequest: anything unrecognised is dropped rather than rejected. */
export function resolveHomeLaunch(search: Record<string, unknown>): LaunchRequest {
  const { place, screen } = search;
  return {
    ...(isPlace(place) ? { place } : {}),
    ...(isLaunchScreen(screen) ? { screen } : {}),
  };
}
