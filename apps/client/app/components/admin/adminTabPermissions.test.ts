import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ANALYTICS_PAGE_READ,
  CREDITS_ANALYTICS_READ,
  CREDITS_PAGE_READ,
  meetsAdminPermissionRequirement,
  MODEL_LOGS_READ,
  MODERATION_INCIDENTS_READ,
  MODERATION_PAGE_READ,
  SETTINGS_PAGE_READ,
  STATUS_PAGE_READ,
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
    expect(canOpenAdminTab(delegate('identity:manage'), AdminTab.Waitlist)).toBe(true);
  });

  it('keeps unmapped tabs full-admin only, whatever the delegate holds', () => {
    const everything = delegate('support:read', 'settings:manage', 'users:moderate', 'credits:adjust');
    expect(canOpenAdminTab(everything, AdminTab.Users)).toBe(false);
    expect(canOpenAdminTab(everything, AdminTab.Organizations)).toBe(false);
    expect(canOpenAdminTab(everything, AdminTab.Spaces)).toBe(false);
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

  it('opens Identity providers to a settings manager or an identity manager, and OAuth clients to the latter only', () => {
    expect(canOpenAdminTab(delegate('identity:manage'), AdminTab.IdentityProviders)).toBe(true);
    expect(canOpenAdminTab(delegate('support:read', 'users:moderate'), AdminTab.IdentityProviders)).toBe(false);
    expect(DELEGATED_ADMIN_TAB_PERMISSIONS[AdminTab.IdentityProviders]).toEqual(['settings:manage', 'identity:manage']);
    expect(canOpenAdminTab(delegate('identity:manage'), AdminTab.OAuthClients)).toBe(true);
    expect(canOpenAdminTab(delegate('settings:manage', 'support:read'), AdminTab.OAuthClients)).toBe(false);
    expect(DELEGATED_ADMIN_TAB_PERMISSIONS[AdminTab.OAuthClients]).toBe('identity:manage');
  });

  it('opens the settings-managed operations tabs to a settings manager and not to a support reader', () => {
    for (const tab of [AdminTab.SystemHealth, AdminTab.SlackWorkspaces, AdminTab.Team]) {
      expect(canOpenAdminTab(delegate('settings:manage'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('support:read', 'users:moderate', 'credits:adjust'), tab)).toBe(false);
    }
  });

  it('opens the reporting tabs to a support reader and not to other delegates', () => {
    for (const tab of [AdminTab.Analytics, AdminTab.ModelMetrics, AdminTab.SlackMetrics]) {
      expect(canOpenAdminTab(delegate('support:read'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('settings:manage', 'users:moderate', 'credits:adjust'), tab)).toBe(false);
    }
  });

  it('opens Dashboard, Revenue and Credits to an analytics reader and not to a support reader or other delegates', () => {
    for (const tab of [AdminTab.Dashboard, AdminTab.Revenue, AdminTab.CreditAnalytics]) {
      expect(canOpenAdminTab(delegate('analytics:read'), tab)).toBe(true);
      expect(
        canOpenAdminTab(delegate('support:read', 'settings:manage', 'users:moderate', 'credits:adjust'), tab)
      ).toBe(false);
    }
  });

  it('opens Security and Rapid reply to a support reader and not to a settings manager alone', () => {
    for (const tab of [AdminTab.SecurityDashboard, AdminTab.RapidReply]) {
      expect(canOpenAdminTab(delegate('support:read'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('settings:manage', 'users:moderate', 'credits:adjust'), tab)).toBe(false);
    }
  });

  it('opens Status page to a status manager and a support reader, and to no other delegate', () => {
    expect(canOpenAdminTab(delegate('status:manage'), AdminTab.StatusPage)).toBe(true);
    expect(canOpenAdminTab(delegate('support:read'), AdminTab.StatusPage)).toBe(true);
    expect(canOpenAdminTab(delegate('settings:manage', 'users:moderate', 'credits:adjust'), AdminTab.StatusPage)).toBe(
      false
    );
  });

  it('refuses Status page to an org admin with no admin permissions', () => {
    expect(canOpenAdminTab({ isAdmin: false, adminPermissions: [] }, AdminTab.StatusPage)).toBe(false);
  });

  it('opens Model logs and Moderation review to logs:read_restricted and not to a support reader or moderator', () => {
    for (const tab of [AdminTab.ModelLogs, AdminTab.ModerationIncidents]) {
      expect(canOpenAdminTab(delegate('logs:read_restricted'), tab)).toBe(true);
      expect(canOpenAdminTab(delegate('support:read', 'users:moderate', 'settings:manage'), tab)).toBe(false);
    }
  });

  it('opens Organizations and Spaces to an orgs:manage delegate and to no other delegate', () => {
    expect(canOpenAdminTab(delegate('orgs:manage'), AdminTab.Organizations)).toBe(true);
    expect(canOpenAdminTab(delegate('orgs:manage'), AdminTab.Spaces)).toBe(true);
    expect(canEnterAdminConsole(delegate('orgs:manage'))).toBe(true);
    expect(
      canOpenAdminTab(delegate('users:moderate', 'support:read', 'settings:manage', 'credits:adjust'), AdminTab.Spaces)
    ).toBe(false);
  });

  it('refuses everything to a user with no admin role', () => {
    expect(canOpenAdminTab({ isAdmin: false }, AdminTab.Modals)).toBe(false);
    expect(canOpenAdminTab(null, AdminTab.Modals)).toBe(false);
  });
});

// Admission counts mapped tabs; the console then falls back to the first sidebar tab it can draw.
// A mapped tab off the sidebar (Model logs, reached by link) is fine only while its permission also
// opens an ungated sidebar tab, or it would admit a delegate to a console with no tab.
it('maps only tabs whose permission opens an ungated sidebar tab', () => {
  const ungatedSidebarTabs = SIDEBAR_SECTIONS.flatMap(section => section.items)
    .filter(item => !item.gate)
    .map(item => item.tab);
  const entries = Object.entries(DELEGATED_ADMIN_TAB_PERMISSIONS).map(([tab, requirement]) => [
    Number(tab),
    requirement,
  ]);
  for (const [tab, requirement] of entries) {
    if (ungatedSidebarTabs.includes(tab as AdminTab)) continue;
    expect(entries.some(([other, req]) => req === requirement && ungatedSidebarTabs.includes(other as AdminTab))).toBe(
      true
    );
  }
});

const PAGES_API = path.resolve(__dirname, '../../../pages/api');
const NAMED_REQUIREMENTS: Record<string, AdminPermissionRequirement> = {
  SETTINGS_PAGE_READ,
  MODERATION_PAGE_READ,
  CREDITS_PAGE_READ,
  MODEL_LOGS_READ,
  MODERATION_INCIDENTS_READ,
  ANALYTICS_PAGE_READ,
  CREDITS_ANALYTICS_READ,
  STATUS_PAGE_READ,
};

const routeSource = (route: string) => readFileSync(path.join(PAGES_API, route), 'utf8');

/** The requirement a route file declares for `method` in its `adminApi({ adminPermissions })`. */
function declaredRequirement(source: string, method: string): AdminPermissionRequirement | undefined {
  const block = source.match(/adminPermissions:\s*\{([^}]*)\}/)?.[1] ?? '';
  const value = block.match(new RegExp(`\\b${method}:\\s*('[^']+'|\\[[^\\]]*\\]|[A-Z_]+)`))?.[1];
  if (!value) return undefined;
  if (value.startsWith("'")) return value.slice(1, -1) as AdminPermissionRequirement;
  if (value.startsWith('[')) {
    return [...value.matchAll(/'([^']+)'/g)].map(match => match[1]) as AdminPermissionRequirement;
  }
  return NAMED_REQUIREMENTS[value];
}

const fullAdminMethods = (source: string) =>
  [...(source.match(/fullAdminMethods:\s*\[([^\]]*)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(match => match[1]);

const HANDLER_START = /\)\s*\.(get|post|put|patch|delete)\(\s*async\b/gi;

/**
 * The full-admin checks (`isFullAdmin(`, `assertFullAdmin...(`) a route runs on `method`: in that
 * method's handler or in code outside every handler. Other methods' handlers are skipped, so a
 * full-admin-only write does not count against a delegated GET in the same file.
 */
function fullAdminChecks(source: string, method: string): string[] {
  const starts = [...source.matchAll(HANDLER_START)];
  const scanned = starts.length
    ? [
        source.slice(0, starts[0].index),
        ...starts.map((start, i) =>
          start[1].toUpperCase() === method ? source.slice(start.index, starts[i + 1]?.index) : ''
        ),
      ].join('\n')
    : source;
  return [...scanned.matchAll(/\b(isFullAdmin|assertFullAdmin\w*)\(/g)].map(match => match[1]);
}

describe('fullAdminChecks', () => {
  const route = (body: string) =>
    `const handler = adminApi({ adminPermissions: { GET: 'users:moderate', PUT: 'users:moderate' } })${body};`;

  it('finds a check in the method handler', () => {
    const source = route(
      `.get(async (req, res) => {\n  if (!isFullAdmin(req.user)) throw new ForbiddenError('x');\n})`
    );
    expect(fullAdminChecks(source, 'GET')).toEqual(['isFullAdmin']);
  });

  it('finds a full-admin assert helper', () => {
    const source = route(`\n  .get(async (req, res) => {\n    assertFullAdminForSpaces(req.user);\n  })`);
    expect(fullAdminChecks(source, 'GET')).toEqual(['assertFullAdminForSpaces']);
  });

  it("skips another method's handler", () => {
    const source = route(
      `\n  .get(async (req, res) => res.json({}))\n  .put(async (req, res) => {\n    assertFullAdmin(req.user, 'x');\n  })`
    );
    expect(fullAdminChecks(source, 'GET')).toEqual([]);
    expect(fullAdminChecks(source, 'PUT')).toEqual(['assertFullAdmin']);
  });

  it('finds a check outside every handler', () => {
    const source = `const load = (user: User) => { assertFullAdmin(user, 'x'); };\n${route('.get(async (req, res) => load(req.user))')}`;
    expect(fullAdminChecks(source, 'GET')).toEqual(['assertFullAdmin']);
  });
});

// The routes each tab loads, plus a sample of its writes, as `METHOD route-file`. A delegate holding
// only the tab's mapped permission must pass every one, or the tab would open onto a 403: the declared
// requirement admits it, the method is not in fullAdminMethods and the handler makes no full-admin check.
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
    AdminTab.OAuthClients,
    [
      'GET admin/oauth-clients/index.ts',
      'GET admin/oauth-clients/stats.ts',
      'GET admin/oauth-clients/[id]/roles/index.ts',
    ],
  ],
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
  [
    AdminTab.ModerationIncidents,
    [
      'GET admin/moderation-incidents/index.ts',
      'GET admin/moderation-incidents/summary.ts',
      'GET admin/moderation-incidents/[id]/view.ts',
    ],
  ],
  [
    AdminTab.Spaces,
    [
      'GET admin/spaces/index.ts',
      'GET admin/spaces/[id]/index.ts',
      'GET admin/spaces/[id]/audit-events.ts',
      'DELETE admin/spaces/[id]/index.ts',
      'DELETE admin/spaces/[id]/members/[userId].ts',
    ],
  ],
  [AdminTab.ModelMetrics, ['GET admin/analytics.ts', 'GET admin/model-metrics.ts', 'GET admin/spend.ts']],
  [AdminTab.SlackMetrics, ['GET admin/event-metrics.ts']],
  [
    AdminTab.Dashboard,
    [
      'GET admin/analytics/overview.ts',
      'GET admin/analytics/by-country.ts',
      'GET admin/action-counts.ts',
      'GET admin/spend.ts',
      'GET admin/spend-explorer/features.ts',
      'GET admin/revenue.ts',
      'GET admin/signup-timeseries.ts',
    ],
  ],
  [
    AdminTab.CreditAnalytics,
    [
      'GET admin/credit-economy.ts',
      'GET admin/elevenlabs-usage.ts',
      'GET admin/model-prices.ts',
      'GET admin/organizations/picker.ts',
      'GET admin/platform-usage.ts',
      'GET admin/platform-usage/endpoints.ts',
      'GET admin/provider-invoices.ts',
      'GET admin/side-apps/index.ts',
      'GET admin/side-apps/[clientId]/users.ts',
      'GET admin/spend-reconciliation.ts',
      'GET admin/usage-margin.ts',
      'GET admin/subscriptions/index.ts',
      'GET admin/subscriptions/usage.ts',
    ],
  ],
  [
    AdminTab.StatusPage,
    [
      'GET admin/status-page/overview.ts',
      'GET admin/status-page/incidents/index.ts',
      'GET admin/status-page/incidents/[id]/index.ts',
      'GET admin/status-page/components/index.ts',
      'GET admin/status-page/ops-signals.ts',
    ],
  ],
  [
    AdminTab.Revenue,
    [
      'GET admin/revenue.ts',
      'GET admin/payments/index.ts',
      'GET admin/payments/summary.ts',
      'GET admin/payments/export.ts',
      'GET admin/payment-fulfillment.ts',
      'GET admin/subscriptions/index.ts',
      'GET admin/subscriptions/usage.ts',
    ],
  ],
];

// Routes a tab calls that gate inside their handler (baseApi) rather than declaring adminPermissions, so
// TAB_ROUTES cannot read their requirement. Each must test the shared requirement that the tab's
// permission satisfies.
const HANDLER_GATED_TAB_ROUTES: ReadonlyArray<[AdminTab, readonly string[]]> = [
  [AdminTab.CreditAnalytics, ['usage/index.ts', 'admin/transactions.ts', 'admin/session-usage.ts']],
];

describe.each(HANDLER_GATED_TAB_ROUTES)('tab %s handler-gated routes', (tab, routes) => {
  it.each(routes)('checks the shared analytics requirement: %s', route => {
    expect(DELEGATED_ADMIN_TAB_PERMISSIONS[tab]).toBe('analytics:read');
    expect(meetsAdminPermissionRequirement(delegate('analytics:read'), ANALYTICS_PAGE_READ)).toBe(true);
    expect(routeSource(route)).toMatch(/meetsAdminPermissionRequirement\([^)]*ANALYTICS_PAGE_READ[^)]*\)/);
  });
});

describe.each(TAB_ROUTES)('tab %s', (tab, routes) => {
  it.each(routes)('is served to its mapped permission alone: %s', entry => {
    const requirement = DELEGATED_ADMIN_TAB_PERMISSIONS[tab];
    expect(requirement).toBeDefined();
    const [method, route] = entry.split(' ');
    const source = routeSource(route);
    const declared = declaredRequirement(source, method);
    expect(declared).toBeDefined();
    expect(fullAdminMethods(source)).not.toContain(method);
    expect(fullAdminChecks(source, method)).toEqual([]);
    const holders = typeof requirement === 'string' ? [requirement] : (requirement ?? []);
    for (const permission of holders) {
      expect(meetsAdminPermissionRequirement(delegate(permission), declared as AdminPermissionRequirement)).toBe(true);
    }
  });
});

// The model log routes keep per-row full-admin checks (a log whose owner is unresolved, logs owned by
// admins), so they are checked for their declared requirement only.
it.each(['GET admin/model-logs.ts', 'GET admin/model-logs/[id].ts'])(
  'Model logs: %s admits its mapped permission',
  entry => {
    const requirement = DELEGATED_ADMIN_TAB_PERMISSIONS[AdminTab.ModelLogs] as AdminPermissionRequirement;
    const [method, route] = entry.split(' ');
    const source = routeSource(route);
    const declared = declaredRequirement(source, method);
    expect(declared).toBeDefined();
    expect(fullAdminMethods(source)).not.toContain(method);
    expect(
      meetsAdminPermissionRequirement(delegate(requirement as string), declared as AdminPermissionRequirement)
    ).toBe(true);
  }
);

// The Invite Center shows an identity:manage delegate only the Partner signups section, so these two
// reads must accept it even though the Waitlist tab maps other permissions too.
it.each(['GET admin/partner-signup-rules/index.ts', 'GET admin/grant-packages/index.ts'])(
  'serves the Partner signups section to identity:manage alone: %s',
  entry => {
    const [method, route] = entry.split(' ');
    const source = routeSource(route);
    const declared = declaredRequirement(source, method);
    expect(declared).toBeDefined();
    expect(fullAdminMethods(source)).not.toContain(method);
    expect(fullAdminChecks(source, method)).toEqual([]);
    expect(meetsAdminPermissionRequirement(delegate('identity:manage'), declared as AdminPermissionRequirement)).toBe(
      true
    );
  }
);

// Full-admin-only writes: the UI disables them for a delegate with the full-admin reason, so they are outside
// TAB_ROUTES. The OAuth client PATCH and secret rotation are identity:manage except on a first-party client
// (and, for PATCH, a federatedIdp change), which the handlers guard with assertFullAdmin.
it.each([
  'POST admin/identity-providers/index.ts',
  'PUT admin/identity-providers/[id].ts',
  'POST admin/oauth-clients/index.ts',
  'POST admin/partner-signup-rules/backfill.ts',
])('lists %s in fullAdminMethods', entry => {
  const [method, route] = entry.split(' ');
  expect(fullAdminMethods(routeSource(route))).toContain(method);
});

it('guards an OAuth client federatedIdp change and a first-party client with full-admin checks', () => {
  const source = routeSource('admin/oauth-clients/[id]/index.ts');
  expect(fullAdminMethods(source)).not.toContain('PATCH');
  expect(fullAdminChecks(source, 'PATCH')).toEqual(['assertFullAdmin', 'isFullAdmin', 'assertFullAdmin']);
});

it("delegates an OAuth client's secret rotation to identity:manage except on a first-party client", () => {
  const source = routeSource('admin/oauth-clients/[id]/rotate-secret.ts');
  expect(fullAdminMethods(source)).not.toContain('POST');
  const declared = declaredRequirement(source, 'POST');
  expect(declared).toBeDefined();
  expect(meetsAdminPermissionRequirement(delegate('identity:manage'), declared as AdminPermissionRequirement)).toBe(
    true
  );
  expect(fullAdminChecks(source, 'POST')).toEqual(['isFullAdmin', 'assertFullAdmin']);
});

// These controls are gated on settings:manage in the UI (OAuth role edits, deletes), a stronger permission
// than their tab's identity:manage, so they are deliberately outside TAB_ROUTES.
it.each([
  'POST admin/oauth-clients/[id]/roles/index.ts',
  'DELETE admin/oauth-clients/[id]/roles/[key].ts',
  'DELETE admin/identity-providers/[id].ts',
  'DELETE admin/partner-signup-rules/[id].ts',
])('declares settings:manage for a control the UI gates on it: %s', entry => {
  const [method, route] = entry.split(' ');
  const declared = declaredRequirement(routeSource(route), method);
  expect(declared).toBeDefined();
  expect(meetsAdminPermissionRequirement(delegate('settings:manage'), declared as AdminPermissionRequirement)).toBe(
    true
  );
  expect(meetsAdminPermissionRequirement(delegate('identity:manage'), declared as AdminPermissionRequirement)).toBe(
    false
  );
});

describe('canEnterAdminConsole', () => {
  it('admits a full admin and a delegate with a tab to open', () => {
    expect(canEnterAdminConsole(admin)).toBe(true);
    expect(canEnterAdminConsole(delegate('settings:manage'))).toBe(true);
    expect(canEnterAdminConsole(delegate('support:read'))).toBe(true);
    expect(canEnterAdminConsole(delegate('logs:read_restricted'))).toBe(true);
  });

  it('turns away a delegate whose permissions open no tab', () => {
    expect(canEnterAdminConsole(delegate('users:impersonate'))).toBe(false);
  });

  it('turns away a user with no admin permissions', () => {
    expect(canEnterAdminConsole({ isAdmin: false, adminPermissions: [] })).toBe(false);
    expect(canEnterAdminConsole(undefined)).toBe(false);
  });
});
