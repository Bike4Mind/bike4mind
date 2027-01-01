import type { ElementType } from 'react';
import type { AdminActionCountKey } from '@bike4mind/server-utils/app/components/admin/adminActionCounts';
import {
  Activity,
  AppWindow,
  ArrowRightLeft,
  AudioLines,
  Bot,
  Brain,
  BookMarked,
  BookOpen,
  Boxes,
  Building2,
  ChartColumn,
  ChartLine,
  ChartSpline,
  ChartColumnStacked,
  Clock,
  Code,
  Coins,
  CreditCard,
  Crosshair,
  Database,
  FileText,
  Fingerprint,
  ChartCandlestick,
  FileExclamationPoint,
  Gauge,
  GraduationCap,
  Gavel,
  GitBranch,
  GitPullRequest,
  Globe,
  Handshake,
  Hash,
  ImageOff,
  MessageSquareWarning,
  HeartPulse,
  Inbox,
  Key,
  KeyRound,
  Layers,
  LayoutDashboard,
  LifeBuoy,
  Lock,
  MailCheck,
  Megaphone,
  MessageSquare,
  MessagesSquare,
  Network,
  Newspaper,
  NotebookText,
  Package,
  Plug,
  Radar,
  RadioTower,
  Scale,
  ScanSearch,
  ScrollText,
  ClipboardCheck,
  Settings,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  Tag,
  Timer,
  TrendingUp,
  UserCheck,
  UserSearch,
  Users,
  UsersRound,
  Webhook,
  Workflow,
  Wrench,
  Zap,
} from 'lucide-react';

export enum AdminTab {
  Users = 0,
  AdminSettings = 1,
  Feedback = 2,
  Analytics = 3,
  // 4, 11, 16, 17 and 35 were tabs that no longer exist; never reuse them.
  /** Retired page; keep the persisted value and URL redirect. */
  RegistrationInvites = 5,
  Migrate = 6,
  Modals = 7,
  Files = 8,
  Documentation = 9,
  WorldTime = 10,
  Waitlist = 12,
  Subscriptions = 13,
  Organizations = 14,
  CreditAnalytics = 15,
  ModelLogs = 18,
  ModelMetrics = 19,
  EventMetrics = 20,
  SystemPrompts = 21,
  IdentityProviders = 22,
  AgentOps = 23,
  Models = 24,
  RapidReply = 25,
  SecurityDashboard = 26,
  EmailVerification = 27,
  Team = 28,
  SystemHealth = 29,
  SlackWorkspaces = 30,
  ToolDefinitions = 31,
  WhatsNewModals = 32,
  SlackMetrics = 33,
  SystemSecrets = 34,
  EmailMarketing = 36,
  WebhookAuditLogs = 37,
  GitHubConnection = 38,
  HelpAnalytics = 39,
  ContextInspector = 40,
  RateLimits = 41,
  DlqReplay = 42,
  IntegrationHealth = 43,
  SreAgent = 44,
  ManageGears = 56,
  ApiReference = 45,
  ArchitectureDiagrams = 47,
  Dependencies = 48,
  ApiCookbook = 49,
  /** Retired page: its slug redirects to the Security page's Scans view (adminTabSlugs.ts). */
  SecOpsTriage = 51,
  VoiceSettings = 52,
  AgentExecutions = 53,
  PublishedPages = 54,
  /** Retired page; keep the persisted value and URL redirect. */
  PartnerSignupRules = 55,
  EmbedKeys = 57,
  /** Retired page: its slug aliases to the Models tab's Discovery section (adminTabSlugs.ts). */
  ModelLifecycle = 58,
  PrReport = 59,
  RetrievalRate = 60,
  ApiKeyScopePreflight = 61,
  ReleaseNotes = 62,
  OAuthClients = 63,
  GrowthPricing = 64,
  IntegrationDemand = 65,
  AuditLog = 66,
  Dashboard = 67,
  SignupDomainHolds = 68,
  SignupRiskReview = 69,
  /** Retired page; keep the persisted value and URL redirect. */
  HeldSignupGrants = 70,
  PreferenceArena = 71,
  Revenue = 72,
  ShadowDetections = 73,
  ModerationIncidents = 74,
  StripeDisputes = 75,
  Approvals = 76,
  Tutorials = 77,
  AiOperations = 78,
  LegacyApiKeys = 79,
  Roles = 80,
  AccessReview = 81,
  SpendExplorer = 82,
  SpendMonitor = 83,
  TextModerationReview = 84,
  Spaces = 85,
  StatusPage = 86,
  FileRepair = 87,
  PaymentReviews = 88,
}

/**
 * Conditional-visibility gate keys. An item with a `gate` only renders when the
 * matching boolean (derived from SidebarNav props) is true.
 */
export type SidebarGate = 'userMigration';

/**
 * An item's end marker: the count of its queue (an AdminActionCountKey), or the Subscriptions
 * "new since your last visit" dot. See "Sidebar badges" in DESIGN_GUIDE.md.
 */
export type SidebarBadge = AdminActionCountKey | 'newSubscriptions';

export type SidebarItem = {
  /** A lucide stroke icon; the sidebar renders it at 16 px with a 2 px stroke. */
  Icon: ElementType;
  tab: AdminTab;
  /** One line in a 248 px sidebar: keep it short ("Credits", not "Credit Analytics"). */
  label: string;
  /** Former names the sidebar filter still matches, so a renamed page stays findable. */
  aliases?: readonly string[];
  testid?: string;
  gate?: SidebarGate;
  badge?: SidebarBadge;
  /** The count a delegated admin sees in place of `badge`. */
  delegateBadge?: AdminActionCountKey;
  /** A copy shown in the Pinned group: it never renders active or carries a badge, its home row does. */
  pinned?: boolean;
};

/** A link to a contributed admin page (a premium route that is not an `AdminTab`); see adminContributedPages.ts. */
export type SidebarPageLink = {
  /** A lucide stroke icon; the sidebar renders it at 16 px with a 2 px stroke. */
  Icon: ElementType;
  label: string;
  /** The page's literal path, also the link's href. */
  path: string;
  testid?: string;
};

export type SidebarSection = {
  /** Stable key - persisted (the "More" state) and used in rail testids. */
  key: string;
  /** Used only on the collapsed icon rail, where it stands in for the whole section. */
  Icon: ElementType;
  label: string;
  /** Most used first: a long section shows only its first SIDEBAR_MORE_VISIBLE items until "More". */
  items: SidebarItem[];
  /** Contributed pages, listed after `items` and counted with them for "More". Never set on SIDEBAR_SECTIONS itself. */
  pages?: SidebarPageLink[];
};

/** One row of a section: a tab item or a contributed page link. */
export type SidebarEntry = { kind: 'tab'; item: SidebarItem } | { kind: 'page'; page: SidebarPageLink };

/** A section's rows in display order: its tab items, then its contributed pages. */
export const sectionEntries = (section: SidebarSection): SidebarEntry[] => [
  ...section.items.map((item): SidebarEntry => ({ kind: 'tab', item })),
  ...(section.pages ?? []).map((page): SidebarEntry => ({ kind: 'page', page })),
];

/** Paths compare equal across a trailing slash and letter case, as the router matches them. */
export const isSamePagePath = (a: string, b: string): boolean => {
  const normalize = (path: string) => path.replace(/\/+$/, '').toLowerCase();
  return normalize(a) === normalize(b);
};

/**
 * Single source of truth for the admin sidebar. Each `AdminTab` that has a sidebar entry appears
 * exactly once here - adding a tab is a one-line change. Sections and naming follow the "Sidebar"
 * rules in DESIGN_GUIDE.md. The `testid` values are what the E2E page objects select on.
 */
export const SIDEBAR_SECTIONS: SidebarSection[] = [
  {
    key: 'overview',
    Icon: LayoutDashboard,
    label: 'Overview',
    items: [
      { Icon: LayoutDashboard, tab: AdminTab.Dashboard, label: 'Dashboard', testid: 'admin-dashboard-tab-btn' },
      { Icon: ChartLine, tab: AdminTab.Analytics, label: 'Analytics' },
      { Icon: HeartPulse, tab: AdminTab.SystemHealth, label: 'System health' },
      { Icon: Activity, tab: AdminTab.EventMetrics, label: 'Event metrics' },
      { Icon: LifeBuoy, tab: AdminTab.HelpAnalytics, label: 'Help analytics', testid: 'admin-help-analytics-btn' },
    ],
  },
  {
    key: 'people',
    Icon: Users,
    label: 'People',
    items: [
      { Icon: Users, tab: AdminTab.Users, label: 'Users', testid: 'admin-users-tab-btn' },
      { Icon: Building2, tab: AdminTab.Organizations, label: 'Organizations', testid: 'admin-organizations-tab-btn' },
      { Icon: Boxes, tab: AdminTab.Spaces, label: 'Spaces', testid: 'admin-spaces-tab-btn' },
      {
        Icon: Inbox,
        tab: AdminTab.Waitlist,
        label: 'Invite Center',
        aliases: ['Waitlist'],
        testid: 'admin-waitlist-tab-btn',
        badge: 'waitingSubscribers',
        delegateBadge: 'heldSignupGrants',
      },
      { Icon: Megaphone, tab: AdminTab.EmailMarketing, label: 'Email marketing' },
      { Icon: UsersRound, tab: AdminTab.Team, label: 'Team' },
      { Icon: ShieldCheck, tab: AdminTab.Roles, label: 'Roles', testid: 'admin-roles-btn' },
      { Icon: MessageSquare, tab: AdminTab.Feedback, label: 'Feedback', badge: 'feedback' },
      { Icon: MailCheck, tab: AdminTab.EmailVerification, label: 'Email verification' },
      { Icon: Handshake, tab: AdminTab.SignupDomainHolds, label: 'Signup domain holds', badge: 'signupDomainHolds' },
      {
        Icon: UserSearch,
        tab: AdminTab.SignupRiskReview,
        label: 'Risk review',
        testid: 'admin-signup-risk-review-btn',
        badge: 'signupRiskReview',
      },
      {
        Icon: Crosshair,
        tab: AdminTab.ShadowDetections,
        label: 'Detections',
        testid: 'admin-shadow-detections-btn',
        badge: 'likelyAbuseDetections',
      },
      {
        Icon: Gavel,
        tab: AdminTab.StripeDisputes,
        label: 'Disputes',
        testid: 'admin-stripe-disputes-btn',
        badge: 'stripeDisputes',
      },
      {
        Icon: ScanSearch,
        tab: AdminTab.PaymentReviews,
        label: 'Payment reviews',
        testid: 'admin-payment-reviews-btn',
        badge: 'paymentReviews',
      },
      { Icon: ArrowRightLeft, tab: AdminTab.Migrate, label: 'Migration', gate: 'userMigration' },
    ],
  },
  {
    key: 'money',
    Icon: Coins,
    label: 'Money',
    items: [
      { Icon: ChartSpline, tab: AdminTab.Revenue, label: 'Revenue & payments', testid: 'admin-revenue-btn' },
      { Icon: Coins, tab: AdminTab.CreditAnalytics, label: 'Credits' },
      {
        Icon: ChartColumnStacked,
        tab: AdminTab.SpendExplorer,
        label: 'Spend explorer',
        testid: 'admin-spend-explorer-btn',
      },
      { Icon: ChartCandlestick, tab: AdminTab.SpendMonitor, label: 'Spend monitor', testid: 'admin-spend-monitor-btn' },
      { Icon: CreditCard, tab: AdminTab.Subscriptions, label: 'Subscriptions', badge: 'newSubscriptions' },
      { Icon: Tag, tab: AdminTab.GrowthPricing, label: 'Pricing', testid: 'admin-growth-pricing-btn' },
    ],
  },
  {
    key: 'trust',
    Icon: ShieldCheck,
    label: 'Trust and safety',
    items: [
      { Icon: ShieldCheck, tab: AdminTab.SecurityDashboard, label: 'Security', testid: 'admin-security-dashboard-btn' },
      {
        Icon: ImageOff,
        tab: AdminTab.ModerationIncidents,
        label: 'Moderation review',
        testid: 'admin-moderation-incidents-btn',
        badge: 'moderationReview',
      },
      {
        Icon: MessageSquareWarning,
        tab: AdminTab.TextModerationReview,
        label: 'Text moderation review',
        testid: 'admin-text-moderation-review-btn',
        badge: 'textModerationReview',
      },
      {
        Icon: ScrollText,
        tab: AdminTab.AuditLog,
        label: 'Audit log',
        testid: 'admin-audit-log-btn',
        badge: 'unreviewedAudit',
      },
      { Icon: UserCheck, tab: AdminTab.AccessReview, label: 'Access review', testid: 'admin-access-review-btn' },
      {
        Icon: ClipboardCheck,
        tab: AdminTab.Approvals,
        label: 'Approvals',
        testid: 'admin-approvals-btn',
        badge: 'approvals',
      },
      { Icon: Fingerprint, tab: AdminTab.IdentityProviders, label: 'Identity providers' },
      { Icon: KeyRound, tab: AdminTab.OAuthClients, label: 'OAuth clients', testid: 'admin-oauth-clients-btn' },
      { Icon: Key, tab: AdminTab.ApiKeyScopePreflight, label: 'API key scopes', testid: 'admin-scope-preflight-btn' },
      { Icon: Key, tab: AdminTab.LegacyApiKeys, label: 'Legacy API keys', testid: 'admin-legacy-api-keys-btn' },
      { Icon: Lock, tab: AdminTab.SystemSecrets, label: 'System secrets' },
      {
        Icon: Globe,
        tab: AdminTab.PublishedPages,
        label: 'Published pages',
        testid: 'admin-published-pages-btn',
        badge: 'publishedPages',
      },
    ],
  },
  {
    key: 'ai',
    Icon: Sparkles,
    label: 'AI',
    items: [
      { Icon: Gauge, tab: AdminTab.AiOperations, label: 'AI operations', testid: 'admin-ai-operations-btn' },
      {
        Icon: Brain,
        tab: AdminTab.Models,
        label: 'Models',
        aliases: ['LLM Dashboard', 'Model lifecycle', 'Lifecycle', 'Model pricing', 'Model prices', 'Discovery'],
        testid: 'admin-models-tab-btn',
        badge: 'modelLifecycle',
      },
      { Icon: Bot, tab: AdminTab.AgentOps, label: 'Agents' },
      { Icon: FileText, tab: AdminTab.SystemPrompts, label: 'System prompts' },
      { Icon: Wrench, tab: AdminTab.ToolDefinitions, label: 'Tools' },
      { Icon: Settings, tab: AdminTab.ManageGears, label: 'Gears' },
      { Icon: ChartColumn, tab: AdminTab.ModelMetrics, label: 'Model metrics' },
      { Icon: Scale, tab: AdminTab.PreferenceArena, label: 'Preference arena', testid: 'admin-preference-arena-btn' },
      { Icon: ScanSearch, tab: AdminTab.RetrievalRate, label: 'Retrieval', testid: 'admin-retrieval-rate-btn' },
      {
        Icon: Layers,
        tab: AdminTab.ContextInspector,
        label: 'Context inspector',
        testid: 'admin-context-inspector-btn',
      },
      { Icon: Timer, tab: AdminTab.AgentExecutions, label: 'Stuck executions' },
      { Icon: Code, tab: AdminTab.EmbedKeys, label: 'Embed keys', testid: 'admin-embed-keys-btn' },
      { Icon: Zap, tab: AdminTab.RapidReply, label: 'Rapid reply' },
      { Icon: AudioLines, tab: AdminTab.VoiceSettings, label: 'Voice' },
    ],
  },
  {
    key: 'platform',
    Icon: Workflow,
    label: 'Platform',
    items: [
      { Icon: Radar, tab: AdminTab.SreAgent, label: 'SRE agent', testid: 'admin-sre-agent-btn', badge: 'sreAgent' },
      { Icon: RadioTower, tab: AdminTab.StatusPage, label: 'Status page', testid: 'admin-status-page-btn' },
      { Icon: Plug, tab: AdminTab.IntegrationHealth, label: 'Integrations', testid: 'admin-integration-health-btn' },
      {
        Icon: Database,
        tab: AdminTab.DlqReplay,
        label: 'Dead letters',
        testid: 'admin-dlq-replay-btn',
        badge: 'deadLetters',
      },
      { Icon: Gauge, tab: AdminTab.RateLimits, label: 'Rate limits', testid: 'admin-rate-limits-btn' },
      {
        Icon: FileExclamationPoint,
        tab: AdminTab.FileRepair,
        label: 'File repair',
        testid: 'admin-file-repair-btn',
        badge: 'fileRepair',
      },
      { Icon: Hash, tab: AdminTab.SlackWorkspaces, label: 'Slack workspaces' },
      {
        Icon: GitBranch,
        tab: AdminTab.GitHubConnection,
        label: 'GitHub connection',
        testid: 'admin-github-connection-btn',
      },
      { Icon: Webhook, tab: AdminTab.WebhookAuditLogs, label: 'Webhook audit logs', aliases: ['Webhook logs'] },
      { Icon: MessagesSquare, tab: AdminTab.SlackMetrics, label: 'Slack metrics' },
      {
        Icon: TrendingUp,
        tab: AdminTab.IntegrationDemand,
        label: 'Integration demand',
        testid: 'admin-integration-demand-btn',
      },
      { Icon: GitPullRequest, tab: AdminTab.PrReport, label: 'PR digest', testid: 'admin-pr-report-btn' },
    ],
  },
  {
    key: 'settings',
    Icon: Settings,
    label: 'Settings',
    items: [
      { Icon: Settings, tab: AdminTab.AdminSettings, label: 'General', testid: 'admin-settings-btn' },
      { Icon: AppWindow, tab: AdminTab.Modals, label: 'Modals', testid: 'admin-modals-tab-btn' },
      { Icon: Newspaper, tab: AdminTab.WhatsNewModals, label: "What's new" },
      { Icon: GraduationCap, tab: AdminTab.Tutorials, label: 'Tutorials', testid: 'admin-tutorials-btn' },
      { Icon: NotebookText, tab: AdminTab.ReleaseNotes, label: 'Release notes', testid: 'admin-release-notes-btn' },
      { Icon: BookOpen, tab: AdminTab.Documentation, label: 'Docs' },
      { Icon: SquareTerminal, tab: AdminTab.ApiReference, label: 'API reference' },
      { Icon: BookMarked, tab: AdminTab.ApiCookbook, label: 'API cookbook' },
      { Icon: Network, tab: AdminTab.ArchitectureDiagrams, label: 'Architecture' },
      { Icon: Package, tab: AdminTab.Dependencies, label: 'Dependencies' },
      { Icon: Clock, tab: AdminTab.WorldTime, label: 'World time' },
    ],
  },
];

/** Find which section owns a given tab. */
export const findSectionKeyForTab = (tab: AdminTab | string | null): string | undefined =>
  SIDEBAR_SECTIONS.find(section => section.items.some(item => item.tab === tab))?.key;

export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'admin-sidebar-collapsed';
/** Which long sections the admin has expanded past their "More" row. */
export const SIDEBAR_MORE_STORAGE_KEY = 'admin-sidebar-more-sections';

/** A section longer than this collapses behind a "More" row... */
export const SIDEBAR_MORE_THRESHOLD = 7;
/** ...showing this many items above it. */
export const SIDEBAR_MORE_VISIBLE = 5;

/**
 * The rows a section shows and how many sit behind its "More" row. A row `keepPastCut` accepts is
 * never hidden: past the cut it is shown under the visible ones, in order.
 */
export const splitSectionEntries = <T,>(
  entries: T[],
  expanded: boolean,
  keepPastCut: (entry: T) => boolean
): { shown: T[]; hiddenCount: number } => {
  if (expanded || entries.length <= SIDEBAR_MORE_THRESHOLD) return { shown: entries, hiddenCount: 0 };
  const head = entries.slice(0, SIDEBAR_MORE_VISIBLE);
  const keptTail = entries.slice(SIDEBAR_MORE_VISIBLE).filter(keepPastCut);
  const shown = [...head, ...keptTail];
  return { shown, hiddenCount: entries.length - shown.length };
};

/**
 * The items a section shows and how many sit behind its "More" row. The active item and any item
 * with work waiting are never hidden: past the cut they are shown under the visible ones, in order.
 */
export const splitSectionItems = (
  items: SidebarItem[],
  activeTab: AdminTab | string | null,
  expanded: boolean,
  hasWaitingWork: (item: SidebarItem) => boolean = () => false
): { shown: SidebarItem[]; hiddenCount: number } =>
  // A queue with work waiting must not hide under "More", or its badge is never seen.
  splitSectionEntries(items, expanded, item => item.tab === activeTab || hasWaitingWork(item));

/**
 * The sections an admin can see: gated items and tabs `canOpenTab` refuses dropped, contributed
 * pages `canOpenPage` refuses dropped, then (when `query` is non-blank) only the rows whose label
 * or section label contains it. Sections left empty are omitted.
 */
export const filterSidebarSections = (
  sections: SidebarSection[],
  gates: Record<SidebarGate, boolean>,
  query: string,
  canOpenTab: (tab: AdminTab) => boolean = () => true,
  canOpenPage: (page: SidebarPageLink) => boolean = () => true
): SidebarSection[] => {
  const needle = query.trim().toLowerCase();
  return sections
    .map(section => {
      const sectionMatches = needle !== '' && section.label.toLowerCase().includes(needle);
      const items = section.items.filter(
        item =>
          (!item.gate || gates[item.gate]) &&
          canOpenTab(item.tab) &&
          (needle === '' ||
            sectionMatches ||
            [item.label, ...(item.aliases ?? [])].some(name => name.toLowerCase().includes(needle)))
      );
      if (!section.pages) return { ...section, items };
      const pages = section.pages.filter(
        page => canOpenPage(page) && (needle === '' || sectionMatches || page.label.toLowerCase().includes(needle))
      );
      return { ...section, items, pages };
    })
    .filter(section => section.items.length > 0 || (section.pages?.length ?? 0) > 0);
};
