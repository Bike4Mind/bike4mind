import { describe, expect, it } from 'vitest';
import {
  ADMIN_DLQ_REPLAY_TAB_SLUG,
  ADMIN_FEEDBACK_TAB_SLUG,
  ADMIN_MODERATION_INCIDENTS_TAB_SLUG,
  ADMIN_SHADOW_DETECTIONS_TAB_SLUG,
  ADMIN_AUDIT_LOG_TAB_SLUG,
  ADMIN_TAB_PARAM,
  ADMIN_USERS_TAB_SLUG,
  AUDIT_ENTRY_ID_PARAM,
  DLQ_QUEUE_PARAM,
  FEEDBACK_ID_PARAM,
  MODERATION_INCIDENT_ID_PARAM,
  SHADOW_DETECTION_DETECTOR_PARAM,
  QUEST_ID_PARAM,
  adminAuditLogPath,
  adminSettingPath,
  ADMIN_SETTINGS_SECTION_PARAM,
  ADMIN_SETTINGS_TAB_SLUG,
  ADMIN_SETTING_KEY_PARAM,
  adminDlqReplayPath,
  adminFeedbackRecordPath,
  adminModerationIncidentPath,
  adminShadowDetectionsPath,
  adminUserProfilePath,
  sessionPath,
  sessionTurnPath,
  toAbsoluteUrl,
} from './deepLinks';

describe('deepLinks', () => {
  it('addresses an admin feedback record by tab slug and id', () => {
    const url = new URL(adminFeedbackRecordPath('fb-1'), 'https://app.example');
    expect(url.pathname).toBe('/admin');
    expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_FEEDBACK_TAB_SLUG);
    expect(url.searchParams.get(FEEDBACK_ID_PARAM)).toBe('fb-1');
  });

  it('addresses the Dead letters tab, optionally on one queue', () => {
    expect(adminDlqReplayPath()).toBe(`/admin?${ADMIN_TAB_PARAM}=${ADMIN_DLQ_REPLAY_TAB_SLUG}`);
    const url = new URL(adminDlqReplayPath('fab-file-chunk'), 'https://app.example');
    expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_DLQ_REPLAY_TAB_SLUG);
    expect(url.searchParams.get(DLQ_QUEUE_PARAM)).toBe('fab-file-chunk');
  });

  it('addresses the Detections tab, optionally narrowed to one detector', () => {
    expect(adminShadowDetectionsPath()).toBe(`/admin?${ADMIN_TAB_PARAM}=${ADMIN_SHADOW_DETECTIONS_TAB_SLUG}`);
    const url = new URL(adminShadowDetectionsPath('accountCampaign&x=1'), 'https://app.example');
    expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_SHADOW_DETECTIONS_TAB_SLUG);
    expect(url.searchParams.get(SHADOW_DETECTION_DETECTOR_PARAM)).toBe('accountCampaign&x=1');
    expect(url.searchParams.has('x')).toBe(false);
  });

  it('addresses a moderation incident by tab slug and id', () => {
    const url = new URL(adminModerationIncidentPath('inc-1'), 'https://app.example');
    expect(url.pathname).toBe('/admin');
    expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_MODERATION_INCIDENTS_TAB_SLUG);
    expect(url.searchParams.get(MODERATION_INCIDENT_ID_PARAM)).toBe('inc-1');
  });

  it('uses a stable slug rather than the positional AdminTab enum value', () => {
    // A link in a Slack message outlives any reordering of the enum, so the wire format must not
    // be the enum's number.
    expect(adminFeedbackRecordPath('fb-1')).toContain(`${ADMIN_TAB_PARAM}=feedback`);
    expect(adminFeedbackRecordPath('fb-1')).not.toMatch(/tab=\d/);
  });

  it('addresses a session and a turn within it', () => {
    expect(sessionPath('sess-1')).toBe('/notebooks/sess-1');

    const turn = new URL(sessionTurnPath('sess-1', 'quest-1'), 'https://app.example');
    expect(turn.pathname).toBe('/notebooks/sess-1');
    expect(turn.searchParams.get(QUEST_ID_PARAM)).toBe('quest-1');
  });

  it('escapes ids so a crafted id cannot graft extra path or query onto the link', () => {
    const session = new URL(sessionPath('a/../../admin'), 'https://app.example');
    expect(session.pathname).toBe('/notebooks/a%2F..%2F..%2Fadmin');

    const record = new URL(adminFeedbackRecordPath('fb-1&tab=users'), 'https://app.example');
    expect(record.searchParams.get(FEEDBACK_ID_PARAM)).toBe('fb-1&tab=users');
    expect(record.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_FEEDBACK_TAB_SLUG);
  });

  it('opens one user on the admin Users tab', () => {
    const url = new URL(adminUserProfilePath('abc123'), 'https://app.example');
    expect(url.pathname).toBe('/admin');
    expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_USERS_TAB_SLUG);
    expect(url.searchParams.get('userId')).toBe('abc123');

    const crafted = new URL(adminUserProfilePath('x&tab=billing'), 'https://app.example');
    expect(crafted.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_USERS_TAB_SLUG);
    expect(crafted.searchParams.get('userId')).toBe('x&tab=billing');
  });

  it('joins an origin whether or not it carries a trailing slash', () => {
    expect(toAbsoluteUrl('https://app.example', '/admin')).toBe('https://app.example/admin');
    expect(toAbsoluteUrl('https://app.example/', '/admin')).toBe('https://app.example/admin');
    expect(toAbsoluteUrl('https://app.example///', '/admin')).toBe('https://app.example/admin');
  });

  it('adminAuditLogPath builds a tab URL with only the defined filters', () => {
    const url = new URL(
      adminAuditLogPath({ severity: 'critical', category: undefined, action: 'user.deleted' }, 'entry-1'),
      'https://app.example'
    );
    expect(url.pathname).toBe('/admin');
    expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_AUDIT_LOG_TAB_SLUG);
    expect(url.searchParams.get(AUDIT_ENTRY_ID_PARAM)).toBe('entry-1');
    expect([...url.searchParams.keys()]).toEqual(['tab', 'severity', 'action', 'entryId']);
  });

  it('adminAuditLogPath with no arguments is just the tab', () => {
    expect(adminAuditLogPath()).toBe('/admin?tab=audit-log');
  });

  describe('adminSettingPath', () => {
    it('opens the section that holds the setting and names the setting', () => {
      const url = new URL(adminSettingPath('enforceCredits'), 'https://app.example');
      expect(url.pathname).toBe('/admin');
      expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_SETTINGS_TAB_SLUG);
      expect(url.searchParams.get(ADMIN_SETTINGS_SECTION_PARAM)).toBe('userManagement');
      expect(url.searchParams.get(ADMIN_SETTING_KEY_PARAM)).toBe('enforceCredits');
    });

    it('still links to the tab for a key with no known section, and encodes it', () => {
      const url = new URL(adminSettingPath('x&tab=users'), 'https://app.example');
      expect(url.searchParams.get(ADMIN_SETTINGS_SECTION_PARAM)).toBeNull();
      expect(url.searchParams.get(ADMIN_TAB_PARAM)).toBe(ADMIN_SETTINGS_TAB_SLUG);
      expect(url.searchParams.get(ADMIN_SETTING_KEY_PARAM)).toBe('x&tab=users');
    });
  });
});
