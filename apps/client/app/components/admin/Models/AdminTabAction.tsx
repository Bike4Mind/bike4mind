import type { ReactElement } from 'react';
import { Tooltip } from '@mui/joy';
import { useUser } from '@client/app/contexts/UserContext';
import { AdminTab } from '../adminSidebarConfig';
import { canOpenAdminTab } from '../adminTabPermissions';

export const TAB_NOT_OPEN_MESSAGE = 'Only full administrators can open this page';

/**
 * Wraps a link into another admin tab: disabled, with `message` on hover and focus, when the signed-in admin cannot
 * open it. Pass the tab the link lands on, which for a retired tab is the page that replaced it.
 */
export function AdminTabAction({
  tab,
  message = TAB_NOT_OPEN_MESSAGE,
  testId = 'models-tab-blocked-action',
  children,
}: {
  tab: AdminTab;
  message?: string;
  testId?: string;
  children: (disabled: boolean) => ReactElement;
}) {
  const { currentUser } = useUser();
  if (canOpenAdminTab(currentUser, tab)) return children(false);
  return (
    <Tooltip title={message}>
      {/* In a table row, a click on the disabled control must not open the row. */}
      <span tabIndex={0} onClick={event => event.stopPropagation()} data-testid={testId}>
        {children(true)}
      </span>
    </Tooltip>
  );
}
