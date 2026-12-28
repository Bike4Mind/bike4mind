import {
  AiEvents,
  AiEventPayload,
  ApiKeyEventPayload,
  ApiKeyEvents,
  AppFileEventPayload,
  AppFileEvents,
  AuthEventPayload,
  AuthEvents,
  CurationEventPayload,
  CurationEvents,
  LLMEventPayload,
  LLMEvents,
  ElabsEventPayload,
  ElabsEvents,
  FeedbackEventPayload,
  FeedbackEvents,
  FileEventPayload,
  FileEvents,
  InboxEventPayload,
  InboxEvents,
  InviteEventPayload,
  InviteEvents,
  MiscEventPayload,
  MiscEvents,
  ModalEventPayload,
  ModalEvents,
  RegInviteEventPayload,
  RegInviteEvents,
  SessionEventPayload,
  SessionEvents,
  UiNavigationEventPayload,
  UiNavigationEvents,
  ProjectEvents,
  ProjectEventPayloads,
  ProfileEvents,
  ProfileEventPayload,
  FriendshipEvents,
  FriendshipEventPayload,
  OrganizationEvents,
  OrganizationEventPayload,
  UserApiKeyEvents,
  UserApiKeyEventPayload,
  SlackEvents,
  SlackEventPayload,
  HelpEvents,
  HelpEventPayload,
  IntegrationsEvents,
  IntegrationsEventPayload,
  MarketingReportEvents,
  MarketingReportEventPayload,
  BriefcaseEvents,
  BriefcaseEventPayload,
  CreditPurchaseEvents,
  CreditPurchaseEventPayload,
  FirstRunEvents,
  FirstRunEventPayload,
  MfaEnrollmentEvents,
  MfaEnrollmentEventPayload,
  DesktopEvents,
  DesktopEventPayload,
  ExploreEvents,
  ExploreEventPayload,
} from '@bike4mind/common';
import {
  AdminConfigAuditEvents,
  AdminOrgAuditEvents,
  DataLakeAuditEvents,
  EmailAuditEvents,
} from '../../utils/auditLogEvents';

/**
 * Every event family logEvent accepts. A type outside these is refused as an invalid counter
 * event, so a new family must be listed here (index.test.ts checks every family common exports).
 */
const ANALYTICS_EVENT_FAMILIES = [
  BriefcaseEvents,
  MarketingReportEvents,
  AuthEvents,
  SessionEvents,
  ApiKeyEvents,
  UserApiKeyEvents,
  UiNavigationEvents,
  AppFileEvents,
  CurationEvents,
  LLMEvents,
  RegInviteEvents,
  MiscEvents,
  ModalEvents,
  FileEvents,
  ElabsEvents,
  FeedbackEvents,
  InboxEvents,
  AiEvents,
  InviteEvents,
  ProjectEvents,
  ProfileEvents,
  FriendshipEvents,
  OrganizationEvents,
  SlackEvents,
  HelpEvents,
  IntegrationsEvents,
  CreditPurchaseEvents,
  FirstRunEvents,
  MfaEnrollmentEvents,
  DesktopEvents,
  ExploreEvents,
  // Audit-log event families (registered so logAuditEvent -> logEvent does
  // not throw "Invalid counter event" inside withTransaction handlers).
  EmailAuditEvents,
  AdminConfigAuditEvents,
  AdminOrgAuditEvents,
  DataLakeAuditEvents,
] as const;

type EventFamily = (typeof ANALYTICS_EVENT_FAMILIES)[number];
type ValuesOf<Family> = Family extends unknown ? Family[keyof Family] : never;

export type AnalyticsEvents = ValuesOf<EventFamily>;

/**
 * The registry, keyed by event type. Keyed by value rather than by member name because families
 * reuse member names (two `CREATED`s), and a name-keyed spread would silently drop all but one.
 */
export const ANALYTICS_EVENTS: Readonly<Record<AnalyticsEvents, AnalyticsEvents>> = Object.fromEntries(
  ANALYTICS_EVENT_FAMILIES.flatMap(family => Object.values(family).map(event => [event, event]))
) as Record<AnalyticsEvents, AnalyticsEvents>;

/** Whether logEvent will count this type; anything else is refused as an invalid counter event. */
export function isAnalyticsEvent(value: unknown): value is AnalyticsEvents {
  return typeof value === 'string' && Object.hasOwn(ANALYTICS_EVENTS, value);
}

export type AnalyticsEventPayloads =
  | AuthEventPayload
  | SessionEventPayload
  | ApiKeyEventPayload
  | UserApiKeyEventPayload
  | UiNavigationEventPayload
  | AppFileEventPayload
  | CurationEventPayload
  | LLMEventPayload
  | RegInviteEventPayload
  | MiscEventPayload
  | ModalEventPayload
  | FileEventPayload
  | ElabsEventPayload
  | FeedbackEventPayload
  | InboxEventPayload
  | AiEventPayload
  | InviteEventPayload
  | ProjectEventPayloads
  | ProfileEventPayload
  | FriendshipEventPayload
  | OrganizationEventPayload
  | SlackEventPayload
  | HelpEventPayload
  | IntegrationsEventPayload
  | MarketingReportEventPayload
  | BriefcaseEventPayload
  | CreditPurchaseEventPayload
  | FirstRunEventPayload
  | MfaEnrollmentEventPayload
  | DesktopEventPayload
  | ExploreEventPayload;
