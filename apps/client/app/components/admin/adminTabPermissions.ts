import {
  hasAdminPermission,
  isFullAdmin,
  meetsAdminPermissionRequirement,
  MODERATION_PAGE_READ,
  SETTINGS_PAGE_READ,
  CREDITS_PAGE_READ,
  FILE_REPAIR_READ,
  STATUS_PAGE_READ,
  type AdminPermissionRequirement,
} from '@bike4mind/common';
import { AdminTab } from './adminSidebarConfig';

type AdminIdentity = Parameters<typeof hasAdminPermission>[0];

/**
 * The tabs a delegated admin (`adminPermissions` without `isAdmin`) may open, and the permission
 * each one needs. Fail closed: list a tab only once every request it makes accepts that
 * permission server-side. An unlisted tab stays full-admin only, so a delegate never lands on a
 * pane its own requests answer with 403. A list admits any one of its permissions: a write
 * permission's own pages list it beside `support:read`, matching their routes' GET requirement.
 */
export const DELEGATED_ADMIN_TAB_PERMISSIONS: Readonly<Partial<Record<AdminTab, AdminPermissionRequirement>>> = {
  // The modal endpoints' CASL rules grant read and write on settings:manage; What's new adds its
  // variants, highlights and deployment-info routes, all declared settings:manage.
  [AdminTab.Modals]: 'settings:manage',
  [AdminTab.WhatsNewModals]: 'settings:manage',
  [AdminTab.AiOperations]: 'settings:manage',

  // Every route these pages call declares settings:manage: system health and its connection tests,
  // the identity-provider, Slack app, workspace and export routes, and team-members.
  [AdminTab.SystemHealth]: 'settings:manage',
  // Reads accept settings:manage or identity:manage; creating and editing a provider need identity:manage and
  // the tab gates them. Deleting stays settings:manage.
  [AdminTab.IdentityProviders]: ['settings:manage', 'identity:manage'],
  // Every route the page calls accepts identity:manage; registering, editing and rotating need it and the tab
  // gates them.
  [AdminTab.OAuthClients]: 'identity:manage',
  [AdminTab.SlackWorkspaces]: 'settings:manage',
  [AdminTab.Team]: 'settings:manage',

  // settings:manage only, not support:read: a support reader would 403 on the scoped overrides,
  // secrets, release-note and prompt history reads these pages load. General settings locks the
  // FULL_ADMIN_SETTING_KEYS fields for delegates. Secrets rotation and Tutorials stay full-admin:
  // their writes check for a full admin on purpose.
  [AdminTab.AdminSettings]: 'settings:manage',
  [AdminTab.SystemPrompts]: 'settings:manage',
  [AdminTab.SystemSecrets]: 'settings:manage',
  [AdminTab.ReleaseNotes]: 'settings:manage',

  // Read-only for support:read. Their write controls name the permission they need
  // (AdminPermissionAction), or are already decided per row by the server (Approvals, Audit log).
  [AdminTab.RetrievalRate]: 'support:read',
  [AdminTab.WebhookAuditLogs]: 'support:read',
  [AdminTab.HelpAnalytics]: 'support:read',
  [AdminTab.SpendExplorer]: 'support:read',
  [AdminTab.ApiKeyScopePreflight]: 'support:read',
  [AdminTab.LegacyApiKeys]: 'support:read',
  // Its overview and freeze-list GETs accept support:read; freezing and lifting need credits:adjust.
  [AdminTab.SpendMonitor]: 'support:read',
  [AdminTab.IntegrationDemand]: 'support:read',
  [AdminTab.AuditLog]: 'support:read',
  [AdminTab.Approvals]: 'support:read',
  [AdminTab.StripeDisputes]: 'support:read',
  [AdminTab.PaymentReviews]: 'support:read',
  [AdminTab.ShadowDetections]: 'support:read',
  // Reporting with no writes: the analytics, model-metrics, spend, event-metrics and subscription GETs
  // all accept support:read.
  [AdminTab.Analytics]: 'support:read',
  [AdminTab.ModelMetrics]: 'support:read',
  [AdminTab.SlackMetrics]: 'support:read',
  [AdminTab.Revenue]: 'analytics:read',

  // The Dashboard, Revenue and Credits tabs need analytics:read only; the routes only they call declare it,
  // and the reads they share with other pages also accept support:read.
  [AdminTab.Dashboard]: 'analytics:read',
  [AdminTab.CreditAnalytics]: 'analytics:read',

  // Every read declares support:read; the scan, schedule and mapping writes need settings:manage
  // and gate themselves inside the tab (AdminPermissionAction).
  [AdminTab.SecurityDashboard]: 'support:read',
  [AdminTab.RapidReply]: 'support:read',

  // Read-only for support:read: the roles routes' GET declares it. Creating, editing and deleting
  // are full-admin only, so the tab hides those controls from a delegate.
  [AdminTab.Roles]: 'support:read',

  // Reads declare support:read; writes need a full admin and stay disabled for a delegate. The lifecycle queue and
  // Settings section need settings:manage as well and gate themselves.
  [AdminTab.Models]: 'support:read',

  // View-only for support:read; replay actions gate on settings:manage inside the tab. Bodies on queues
  // holding user content also need logs:read_restricted; without it the server withholds them.
  [AdminTab.DlqReplay]: 'support:read',

  // Counts only; retrying a group needs files:repair or settings:manage and gates itself inside the tab.
  [AdminTab.FileRepair]: FILE_REPAIR_READ,

  // Every status page GET declares STATUS_PAGE_READ; incident and component writes need status:manage and gate
  // themselves inside the tab, and retract stays full-admin only.
  [AdminTab.StatusPage]: STATUS_PAGE_READ,

  // Pages whose writes need settings:manage; their GET routes declare the same SETTINGS_PAGE_READ.
  [AdminTab.ToolDefinitions]: SETTINGS_PAGE_READ,
  [AdminTab.ManageGears]: SETTINGS_PAGE_READ,
  [AdminTab.AgentExecutions]: SETTINGS_PAGE_READ,

  // Subscriptions: writes need credits:adjust and its GET routes declare the same CREDITS_PAGE_READ.
  [AdminTab.Subscriptions]: CREDITS_PAGE_READ,
  // A delegate sees only the sections InviteCenterShell grants them: held-grant actions (their list, release
  // and revoke routes declare credits:adjust) and partner signup rules (identity:manage). The rest of Invite
  // Center is full-admin only and relies on that guard.
  [AdminTab.Waitlist]: ['credits:adjust', 'identity:manage'],
  // Pages whose writes need users:moderate; their GET routes declare the same MODERATION_PAGE_READ.
  [AdminTab.EmailVerification]: MODERATION_PAGE_READ,
  [AdminTab.SignupDomainHolds]: MODERATION_PAGE_READ,
  [AdminTab.SignupRiskReview]: MODERATION_PAGE_READ,
  [AdminTab.RateLimits]: MODERATION_PAGE_READ,
  [AdminTab.PublishedPages]: MODERATION_PAGE_READ,
  [AdminTab.TextModerationReview]: MODERATION_PAGE_READ,
  // Every GET these tabs make accepts logs:read_restricted: the lists declare MODEL_LOGS_READ and
  // MODERATION_INCIDENTS_READ, a log's detail and an incident's view need it exactly. Moderation
  // verdicts and escalation need users:moderate and gate themselves inside the tab.
  [AdminTab.ModelLogs]: 'logs:read_restricted',
  [AdminTab.ModerationIncidents]: 'logs:read_restricted',
  // Every admin spaces route declares orgs:manage, with no full-admin check in its handler.
  [AdminTab.Spaces]: 'orgs:manage',
  // The org list, create and roster routes admit orgs:manage, and the org services give it every org's
  // manageMembers (isPlatformRosterAdmin). The tab's credit, billing, segment, group-type, API key,
  // storage and profile-edit controls need other permissions, so they skip their reads and disable.
  [AdminTab.Organizations]: 'orgs:manage',
  // Every route the Email Marketing tab calls is under pages/api/admin/email and admits these on its reads;
  // writes need email:manage, and a send outside the staff domains needs email:send (campaignSendSafeguards).
  [AdminTab.EmailMarketing]: ['email:manage', 'email:send'],
};

export function canOpenAdminTab(user: AdminIdentity, tab: AdminTab): boolean {
  if (isFullAdmin(user)) return true;
  const requirement = DELEGATED_ADMIN_TAB_PERMISSIONS[tab];
  return requirement !== undefined && meetsAdminPermissionRequirement(user, requirement);
}

/**
 * Whether the admin console has anything to show this user. A delegate whose permissions open no
 * tab is turned away rather than shown an empty console.
 */
export function canEnterAdminConsole(user: AdminIdentity): boolean {
  if (isFullAdmin(user)) return true;
  return Object.values(DELEGATED_ADMIN_TAB_PERMISSIONS).some(
    requirement => requirement !== undefined && meetsAdminPermissionRequirement(user, requirement)
  );
}
