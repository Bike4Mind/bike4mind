import { AppUpdateNotice, shownNoticeVersion } from './UpdateNotice';
import type { AppUpdateController } from './useAppUpdate';
import { AppWhatsNewCard } from './WhatsNewCard';

/**
 * The corner notices, one at a time: an update on offer outranks the What's new card, which waits
 * until the update notice is gone rather than stacking over it.
 */
export function AppNotices({ controller, contained }: { controller: AppUpdateController; contained?: boolean }) {
  if (shownNoticeVersion(controller.state, controller.downloadFailed) !== null) {
    return <AppUpdateNotice controller={controller} contained={contained} />;
  }
  return <AppWhatsNewCard contained={contained} />;
}
