/**
 * The one definition of how a feedback report, the session it describes, and the individual turn
 * inside that session are addressed by URL.
 *
 * Four independent parties have to agree on these paths, and none of them can see the others:
 * the Slack payload builder and the email template (server-side, composing an absolute URL from
 * APP_URL), the router's search-param contract, and the admin console that reads the params back
 * out. Encoding the scheme once here is what stops a second, incompatible scheme appearing the
 * next time a channel wants to link to a report.
 *
 * These are pure PATH builders with no environment access, so client code can import them too -
 * a server caller prepends the origin with toAbsoluteUrl().
 */

import { AuditLogFiltersSchema, type AuditLogFilters } from '../types/entities/adminAuditQuery';
import { resolveSettingDefinition, SETTING_TABS } from '../schemas/settings';

/** Search-param names. Shared so a builder and its reader cannot drift onto different spellings. */
export const ADMIN_TAB_PARAM = 'tab';
export const FEEDBACK_ID_PARAM = 'feedbackId';
export const QUEST_ID_PARAM = 'questId';
export const USER_ID_PARAM = 'userId';

/**
 * URL-stable slug for the admin console's Feedback tab.
 *
 * Deliberately NOT the `AdminTab` enum's numeric value: those are positional, so a link built
 * today would silently point at a different tab the first time someone reorders the enum. A link
 * in a Slack message or an email outlives the enum's ordering.
 */
export const ADMIN_FEEDBACK_TAB_SLUG = 'feedback';

/** Deep link to one feedback record in the admin console's Feedback tab. */
export function adminFeedbackRecordPath(feedbackId: string): string {
  const params = new URLSearchParams({
    [ADMIN_TAB_PARAM]: ADMIN_FEEDBACK_TAB_SLUG,
    [FEEDBACK_ID_PARAM]: feedbackId,
  });
  return `/admin?${params.toString()}`;
}

/** Admin console Audit Log tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_AUDIT_LOG_TAB_SLUG = 'audit-log';
export const AUDIT_ENTRY_ID_PARAM = 'entryId';

/** Deep link to the Audit Log tab, optionally pre-filtered and/or opened on one entry. */
export function adminAuditLogPath(filters: AuditLogFilters = {}, entryId?: string): string {
  const params = new URLSearchParams({ [ADMIN_TAB_PARAM]: ADMIN_AUDIT_LOG_TAB_SLUG });
  for (const key of Object.keys(AuditLogFiltersSchema.shape) as Array<keyof AuditLogFilters>) {
    const value = filters[key];
    if (value !== undefined) params.set(key, value);
  }
  if (entryId) params.set(AUDIT_ENTRY_ID_PARAM, entryId);
  return `/admin?${params.toString()}`;
}

/** Admin console Users tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_USERS_TAB_SLUG = 'users';
/** Admin console image moderation incident review tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_MODERATION_INCIDENTS_TAB_SLUG = 'moderation-incidents';
/** Admin console status page tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_STATUS_PAGE_TAB_SLUG = 'status-page';
export const MODERATION_INCIDENT_ID_PARAM = 'incidentId';

/** Deep link to the review page for one image moderation incident. */
export function adminModerationIncidentPath(incidentId: string): string {
  const params = new URLSearchParams({
    [ADMIN_TAB_PARAM]: ADMIN_MODERATION_INCIDENTS_TAB_SLUG,
    [MODERATION_INCIDENT_ID_PARAM]: incidentId,
  });
  return `/admin?${params.toString()}`;
}

/** Admin console text-prompt moderation review tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_TEXT_MODERATION_REVIEW_TAB_SLUG = 'text-moderation-review';

/** Deep link to the text-prompt moderation review list. */
export function adminTextModerationReviewPath(): string {
  const params = new URLSearchParams({ [ADMIN_TAB_PARAM]: ADMIN_TEXT_MODERATION_REVIEW_TAB_SLUG });
  return `/admin?${params.toString()}`;
}

/** Admin console Detections tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_SHADOW_DETECTIONS_TAB_SLUG = 'shadow-detections';
/** Narrows the Detections tab to one detector (apps/client/app/components/admin/shadowDetectionSearch.ts). */
export const SHADOW_DETECTION_DETECTOR_PARAM = 'detectionDetector';

/** Deep link to the Detections tab, which opens on ungraded detections, optionally narrowed to one detector. */
export function adminShadowDetectionsPath(detector?: string): string {
  const params = new URLSearchParams({ [ADMIN_TAB_PARAM]: ADMIN_SHADOW_DETECTIONS_TAB_SLUG });
  if (detector) params.set(SHADOW_DETECTION_DETECTOR_PARAM, detector);
  return `/admin?${params.toString()}`;
}

/** Admin console Dead letters tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_DLQ_REPLAY_TAB_SLUG = 'dlq-replay';
/** Preselects one queue on the Dead letters tab, by its DLQ registry label. */
export const DLQ_QUEUE_PARAM = 'dlqQueue';

/** Deep link to the Dead letters tab, optionally opened on one queue. */
export function adminDlqReplayPath(queueLabel?: string): string {
  const params = new URLSearchParams({ [ADMIN_TAB_PARAM]: ADMIN_DLQ_REPLAY_TAB_SLUG });
  if (queueLabel) params.set(DLQ_QUEUE_PARAM, queueLabel);
  return `/admin?${params.toString()}`;
}

/**
 * Deep link to one user's admin profile. Ids here come from counter logs, so they are not trusted:
 * URLSearchParams encoding keeps a crafted id from grafting extra params onto the link.
 */
export function adminUserProfilePath(userId: string): string {
  const params = new URLSearchParams({ [ADMIN_TAB_PARAM]: ADMIN_USERS_TAB_SLUG, [USER_ID_PARAM]: userId });
  return `/admin?${params.toString()}`;
}

/** Admin console Settings tab slug; same stability rule as ADMIN_FEEDBACK_TAB_SLUG. */
export const ADMIN_SETTINGS_TAB_SLUG = 'admin-settings';
/** Which Settings section (a SETTING_TABS `id`) the tab opens on. */
export const ADMIN_SETTINGS_SECTION_PARAM = 'section';
/** The setting key the Settings tab scrolls to and highlights. */
export const ADMIN_SETTING_KEY_PARAM = 'setting';

/**
 * Deep link to one setting in the admin Settings tab: opens the section that holds it, scrolls to
 * it and highlights it. Shared by the command palette and the admin assistant so both emit the
 * same link. An unknown key still yields a link to the tab, just without a section.
 */
export function adminSettingPath(settingKey: string): string {
  const params = new URLSearchParams({ [ADMIN_TAB_PARAM]: ADMIN_SETTINGS_TAB_SLUG });
  const category = resolveSettingDefinition(settingKey)?.category;
  const section = category && Object.values(SETTING_TABS).find(tab => tab.categories.includes(category));
  if (section) params.set(ADMIN_SETTINGS_SECTION_PARAM, section.id);
  params.set(ADMIN_SETTING_KEY_PARAM, settingKey);
  return `/admin?${params.toString()}`;
}

/** Deep link to a chat session. */
export function sessionPath(sessionId: string): string {
  return `/notebooks/${encodeURIComponent(sessionId)}`;
}

/**
 * Deep link to one turn within a session. The session still loads normally; `questId` tells the
 * thread which turn to scroll to and highlight once it has rendered.
 */
export function sessionTurnPath(sessionId: string, questId: string): string {
  const params = new URLSearchParams({ [QUEST_ID_PARAM]: questId });
  return `${sessionPath(sessionId)}?${params.toString()}`;
}

/**
 * Join an origin and one of the paths above. Tolerates a trailing slash on the base because
 * APP_URL is operator-configured and arrives both ways.
 */
export function toAbsoluteUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}
