import type { IAdminSupportQuest } from '@bike4mind/common';

/**
 * Wire shape of GET /api/admin/moderation-review/[userId]/flagged-message: the one quest a
 * text-moderation hit names. Shared by the route and the review tab's hook.
 */
export interface AdminFlaggedMessageResponse {
  sessionId: string;
  message: IAdminSupportQuest;
}

/** The route's 404 message when the quest or its notebook is gone. */
export const FLAGGED_MESSAGE_GONE = 'This message no longer exists. The user may have deleted the notebook.';
