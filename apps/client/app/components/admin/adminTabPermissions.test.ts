import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CREDITS_PAGE_READ,
  meetsAdminPermissionRequirement,
  MODERATION_PAGE_READ,
  SETTINGS_PAGE_READ,
  type AdminPermissionRequirement,
} from '@bike4mind/common';
import { AdminTab, SIDEBAR_SECTIONS } from './adminSidebarConfig';
import { canEnterAdminConsole, canOpenAdminTab, DELEGATED_ADMIN_TAB_PERMISSIONS } from './adminTabPermissions';

const admin = { isAdmin: true };
const delegate = (...adminPermissions: string[]) => ({ isAdmin: false, adminPermissions });

describe('canOpenAdminTab', () => {
  it('opens every tab for a full admin', () => {
    expect(canOpenAdminTab(admin, AdminTab.Users)).toBe(true);
    expect(canOpenAdminTab(admin, AdminTab.Modals)).toBe(true);
  });

  it('opens a mapped tab for a delegate holding its permission', () => {
    expect(canOpenAdminTab(delegate('settings:manage'), AdminTab.Modals)).toBe(true);
    expect(canOpenAdminTab(delegate('credits:adjust'), AdminTab.Waitlist)).toBe(true);
  });

  it('keeps unmapped tabs full-admin only, whatever the delegate holds', () => {
    const everything = delegate('support:read', 'settings:manage', 'users:moderate', 'credits:adjust');
    expect(canOpenAdminTab(everything, AdminTab.Users)).toBe(false);
    expect(canOpenAdminTab(everything, AdminTab.Organizations)).toBe(false);
    expect(canOpenAdminTab(everything, AdminTab.Feedback)).toBe(false);
    expect(canOpenAdminTab(everything, AdminTab.Tutorials)).toBe(false);
  });

  it('opens the platform settings tabs to a settings manager and not to a support reader', () => {
    const settingsTabs = [
      AdminTab.AdminSettings,
      AdminTab.SystemPrompts,
      AdminTab.SystemSecrets,
      AdminTab.ReleaseNotes,
      AdminTab.WhatsNewModals,
    ];
    for (const tab of settingsTabs) {
      expect(canOpenAdminTab(delegate('settings:manage'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('support:read'), tab)).toBe(false);
    }
  });

  it('refuses a mapped tab to a delegate without its permission', () => {
    expect(canOpenAdminTab(delegate('support:read'), AdminTab.Modals)).toBe(false);
    expect(canOpenAdminTab(delegate('settings:manage'), AdminTab.AuditLog)).toBe(false);
    expect(canOpenAdminTab(delegate('support:read'), AdminTab.Waitlist)).toBe(false);
  });

  it('opens a settings page to either a support reader or a settings manager', () => {
    expect(canOpenAdminTab(delegate('support:read'), AdminTab.ToolDefinitions)).toBe(true);
    expect(canOpenAdminTab(delegate('settings:manage'), AdminTab.ToolDefinitions)).toBe(true);
    expect(canOpenAdminTab(delegate('users:moderate'), AdminTab.ToolDefinitions)).toBe(false);
  });

  it('opens Roles to a support reader and not to other delegates', () => {
    expect(canOpenAdminTab(delegate('support:read'), AdminTab.Roles)).toBe(true);
    expect(canOpenAdminTab(delegate('settings:manage'), AdminTab.Roles)).toBe(false);
    expect(canOpenAdminTab(delegate('credits:adjust', 'users:moderate'), AdminTab.Roles)).toBe(false);
  });

  it('opens Models to a delegate holding support:read and to no other delegate', () => {
    expect(canOpenAdminTab(delegate('support:read'), AdminTab.Models)).toBe(true);
    expect(canOpenAdminTab(delegate('support:read', 'settings:manage'), AdminTab.Models)).toBe(true);
    // GET /api/admin/models declares support:read alone, so settings:manage would only reach a 403.
    expect(canOpenAdminTab(delegate('settings:manage'), AdminTab.Models)).toBe(false);
    expect(canOpenAdminTab(delegate('users:moderate', 'credits:adjust'), AdminTab.Models)).toBe(false);
    expect(DELEGATED_ADMIN_TAB_PERMISSIONS[AdminTab.Models]).toBe('support:read');
  });

  it('opens the settings-managed operations tabs to a settings manager and not to a support reader', () => {
    for (const tab of [AdminTab.SystemHealth, AdminTab.IdentityProviders, AdminTab.SlackWorkspaces, AdminTab.Team]) {
      expect(canOpenAdminTab(delegate('settings:manage'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('support:read', 'users:moderate', 'credits:adjust'), tab)).toBe(false);
    }
  });

  it('opens the reporting tabs to a support reader and not to other delegates', () => {
    for (const tab of [AdminTab.Analytics, AdminTab.ModelMetrics, AdminTab.SlackMetrics, AdminTab.Revenue]) {
      expect(canOpenAdminTab(delegate('support:read'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('settings:manage', 'users:moderate', 'credits:adjust'), tab)).toBe(false);
    }
  });

  it('opens Security and Rapid reply to a support reader and not to a settings manager alone', () => {
    for (const tab of [AdminTab.SecurityDashboard, AdminTab.RapidReply]) {
      expect(canOpenAdminTab(delegate('support:read'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('settings:manage', 'users:moderate', 'credits:adjust'), tab)).toBe(false);
    }
  });

  it('opens Moderation review and Spaces to a moderator and not to a support reader', () => {
    for (const tab of [AdminTab.ModerationIncidents, AdminTab.Spaces]) {
      expect(canOpenAdminTab(delegate('users:moderate'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('support:read', 'settings:manage', 'credits:adjust'), tab)).toBe(false);
    }
  });

  it('refuses everything to a user with no admin role', () => {
    expect(canOpenAdminTab({ isAdmin: false }, AdminTab.Modals)).toBe(false);
    expect(canOpenAdminTab(null, AdminTab.Modals)).toBe(false);
  });
});

// Admission counts mapped tabs; the console then falls back to the first sidebar tab it can draw.
// A mapped tab that is gated or off the sidebar would admit a delegate to a console with no tab.
it('maps only ungated sidebar tabs', () => {
  const ungatedSidebarTabs = SIDEBAR_SECTIONS.flatMap(section => section.items)
    .filter(item => !item.gate)
    .map(item => item.tab);
  for (const tab of Object.keys(DELEGATED_ADMIN_TAB_PERMISSIONS).map(Number)) {
    expect(ungatedSidebarTabs).toContain(tab);
  }
});

const PAGES_API = path.resolve(__dirname, '../../../pages/api');
const NAMED_REQUIREMENTS: Record<string, AdminPermissionRequirement> = {
  SETTINGS_PAGE_READ,
  MODERATION_PAGE_READ,
  CREDITS_PAGE_READ,
};

/** The requirement a route file declares for `method` in its `adminApi({ adminPermissions })`. */
function declaredRequirement(route: string, method: string): AdminPermissionRequirement | undefined {
  const source = readFileSync(path.join(PAGES_API, route), 'utf8');
  const block = source.match(/adminPermissions:\s*\{([^}]*)\}/)?.[1] ?? '';
  const value = block.match(new RegExp(`\\b${method}:\\s*('[^']+'|\\[[^\\]]*\\]|[A-Z_]+)`))?.[1];
  if (!value) return undefined;
  if (value.startsWith("'")) return value.slice(1, -1) as AdminPermissionRequirement;
  if (value.startsWith('[')) {
    return [...value.matchAll(/'([^']+)'/g)].map(match => match[1]) as AdminPermissionRequirement;
  }
  return NAMED_REQUIREMENTS[value];
}

// The routes each tab loads, plus a sample of its writes, as `METHOD route-file`. A delegate holding
// only the tab's mapped permission must pass every one, or the tab would open onto a 403.
// declaredRequirement ignores fullAdminMethods, so the identity-provider POST and PUT must stay out.
const TAB_ROUTES: ReadonlyArray<[AdminTab, readonly string[]]> = [
  [
    AdminTab.SystemHealth,
    [
      'GET admin/system-health.ts',
      'GET admin/system-health/integration-health.ts',
      'POST admin/system-health/test-database.ts',
      'POST admin/system-health/test-email.ts',
      'POST admin/system-health/test-oauth.ts',
    ],
  ],
  [AdminTab.IdentityProviders, ['GET admin/identity-providers/index.ts', 'GET admin/identity-providers/[id].ts']],
  [
    AdminTab.SlackWorkspaces,
    [
      'GET admin/slack-workspaces.ts',
      'PATCH admin/slack-workspaces.ts',
      'GET admin/slack-app/manifest-status.ts',
      'GET slack/export/async.ts',
      'POST slack/export/channel.ts',
    ],
  ],
  [AdminTab.Team, ['GET admin/team-members.ts', 'POST admin/team-members.ts', 'DELETE admin/team-members.ts']],
  [
    AdminTab.Analytics,
    [
      'GET admin/analytics/overview.ts',
      'GET admin/analytics/acquisition.ts',
      'GET admin/analytics/activation.ts',
      'GET admin/analytics/cohorts.ts',
      'GET admin/analytics/top-accounts.ts',
      'GET admin/signup-timeseries.ts',
      'POST admin/users/signup-verdicts.ts',
    ],
  ],
  [
    AdminTab.SecurityDashboard,
    [
      'GET admin/security-dashboard/overview.ts',
      'GET admin/security-dashboard/web.ts',
      'GET admin/security-dashboard/cloud.ts',
      'GET admin/security-dashboard/cloud-prowler.ts',
      'GET admin/security-dashboard/waf-traffic.ts',
      'GET admin/security-dashboard/waf-blocked-requests.ts',
      'GET admin/security-dashboard/waf-logs-insights.ts',
      'GET admin/security-dashboard/incident-signals.ts',
      'GET admin/security-dashboard/incident-state.ts',
      'GET admin/security-dashboard/attack-simulation.ts',
      'GET admin/secops-triage/status.ts',
      'GET admin/security-scan-schedule/[scanType].ts',
      'GET admin/security-scan-schedules/index.ts',
      'GET admin/signup-anomaly.ts',
      'GET admin/signup-timeseries.ts',
    ],
  ],
  [
    AdminTab.RapidReply,
    [
      'GET admin/rapid-reply/mappings/index.ts',
      'GET admin/rapid-reply/mappings/[id].ts',
      'GET admin/rapid-reply/metrics.ts',
    ],
  ],
  [AdminTab.ModelMetrics, ['GET admin/analytics.ts', 'GET admin/model-metrics.ts', 'GET admin/spend.ts']],
  [AdminTab.SlackMetrics, ['GET admin/event-metrics.ts']],
  [
    AdminTab.Revenue,
    [
      'GET admin/revenue.ts',
      'GET admin/payments/index.ts',
      'GET admin/payment-fulfillment.ts',
      'GET admin/subscriptions/index.ts',
      'GET admin/subscriptions/usage.ts',
    ],
  ],
  [
    AdminTab.ModerationIncidents,
    [
      'GET admin/moderation-incidents/index.ts',
      'GET admin/moderation-incidents/summary.ts',
      'GET admin/moderation-incidents/[id]/view.ts',
      'POST admin/moderation-incidents/[id]/verdict.ts',
      'POST admin/moderation-incidents/[id]/escalate.ts',
    ],
  ],
  [
    AdminTab.Spaces,
    [
      'GET admin/spaces/index.ts',
      'GET admin/spaces/[id]/index.ts',
      'DELETE admin/spaces/[id]/index.ts',
      'DELETE admin/spaces/[id]/members/[userId].ts',
    ],
  ],
];

describe.each(TAB_ROUTES)('tab %s', (tab, routes) => {
  it.each(routes)('is served to its mapped permission alone: %s', entry => {
    const requirement = DELEGATED_ADMIN_TAB_PERMISSIONS[tab];
    expect(requirement).toBeDefined();
    const [method, route] = entry.split(' ');
    const declared = declaredRequirement(route, method);
    expect(declared).toBeDefined();
    const holders = typeof requirement === 'string' ? [requirement] : (requirement ?? []);
    for (const permission of holders) {
      expect(meetsAdminPermissionRequirement(delegate(permission), declared as AdminPermissionRequirement)).toBe(true);
    }
  });
});

describe('canEnterAdminConsole', () => {
  it('admits a full admin and a delegate with a tab to open', () => {
    expect(canEnterAdminConsole(admin)).toBe(true);
    expect(canEnterAdminConsole(delegate('settings:manage'))).toBe(true);
    expect(canEnterAdminConsole(delegate('support:read'))).toBe(true);
  });

  it('turns away a delegate whose permissions open no tab', () => {
    expect(canEnterAdminConsole(delegate('users:impersonate'))).toBe(false);
  });

  it('turns away a user with no admin permissions', () => {
    expect(canEnterAdminConsole({ isAdmin: false, adminPermissions: [] })).toBe(false);
    expect(canEnterAdminConsole(undefined)).toBe(false);
  });
});
