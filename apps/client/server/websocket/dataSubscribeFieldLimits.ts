import {
  ORGANIZATION_CUSTOM_ROLE_DETAIL_FIELDS,
  CHAT_MESSAGE_WITHHELD_FIELDS,
  ORGANIZATION_ADMINISTRATOR_ONLY_FIELDS,
  ORGANIZATION_MEMBER_CONTACT_FIELDS,
  ORGANIZATION_MEMBER_CREDIT_FIELDS,
  ORGANIZATION_OWNER_ONLY_FIELDS,
  ORGANIZATION_SECRET_FIELDS,
  OWNER_ONLY_CHAT_MESSAGE_FIELDS,
  OWNER_ONLY_PROMPT_META_PROJECTION_PATHS,
  SERVER_OWNED_SESSION_FIELDS,
  SERVER_OWNED_SESSION_ORIGIN_FIELDS,
  TEMPORARY_SETTING_FIELD,
  USER_SECRET_FIELDS,
  USER_SECRET_SUBFIELD_PATHS,
  USER_SUBFIELD_REDACTED_FIELDS,
} from '@bike4mind/common';

/**
 * Per-collection Mongo projection exclusions for the WS data-subscribe handler.
 *
 * quests: a quest's promptMeta can hold verbatim owner-corpus text - functionCalls[].returnValue
 * (tool output, file contents) and citables[].metadata.fullContext (the retrieved passage behind a
 * citation chip). The excluded paths come from OWNER_ONLY_PROMPT_META_PROJECTION_PATHS in
 * @bike4mind/common, the same lists redactPromptMetaForViewer enforces on the REST paths, so the
 * next owner-only promptMeta field cannot close one transport and leave the other open.
 * This subscription's scope is broader than the sharing-based read check elsewhere (it admits
 * any isGlobalRead session via accessibleBy), so it is stripped at the query-projection level
 * here rather than trusting every future subscriber to redact it themselves. OWNER_ONLY_CHAT_MESSAGE_FIELDS
 * (`pendingAction`) is dropped with those paths for a non-owner. `isQuestOwner` skips
 * the exclusion for the session's own owner: the client cache merges a WS quest update as a
 * top-level spread (react-query.ts), so an unconditional exclusion replaced the owner's own
 * cached returnValue with nothing the moment any live update landed, not just a sharee's.
 * `callback` (the API caller's completion-callback URL and signing key id) is `select: false` on
 * QuestModel, which a change stream ignores, so it is dropped here for EVERY viewer, the owner
 * included: it belongs to the API key that armed it, which may be a collaborator's, not the
 * session owner's. The same goes for `embedding` (the retrieval vector, heavy on every event) and
 * `slackNotification` (internal reply routing): the list is CHAT_MESSAGE_WITHHELD_FIELDS, the set the
 * REST chat routes withhold too. No SPA code reads any of them, so the owner-cache concern above does
 * not apply.
 *
 * organizations: the subscription streams raw org documents, so it reuses the field lists
 * `toSafeOrganization` applies on the REST paths. A Mongo projection is per-query, not
 * per-document, so it can only be stricter: billingContact is kept only for a platform admin. The other
 * groups are also kept for a subscriber whose query is pinned to a verified org where they hold the
 * matching permission: administrator-only fields and member emails follow canAdministerOrganization,
 * budgetAlerts and member credit details follow canViewOrgMemberCredits. Every other subscriber, including a
 * member who may edit the team profile, gets the member view. A custom role's description, permissions and
 * holders follow canViewOrgRoleDetails instead, so someone who only reads usage gets the names; a holder reads
 * their own role's permissions over REST.
 *
 * invites: the subscription matches both invites addressed to the caller and every invite on a
 * project the caller may share, so a raw document carries co-recipients' addresses and addresses
 * resolved from user ids, plus the bearer `token`. The REST paths strip these per document
 * (inviteManager.filterInviteRecipientsToSelf / toSharerInviteViews); a per-query projection cannot,
 * so `recipients` and `typedRecipients` are dropped for every non-admin and `token` for everyone.
 * Client subscribers treat an invite event as a cue to refetch through REST rather than reading it.
 *
 * sessions: REST strips SERVER_OWNED_SESSION_FIELDS and SERVER_OWNED_SESSION_ORIGIN_FIELDS (under
 * `origin.`) for every viewer.
 * A subscription may include both owned and shared sessions, so the query projection must
 * exclude them for everyone, including the owner, to match the REST response shape.
 *
 * users: mirrors the REST self-view (redactUserSecretsForSelf). A projection can only exclude, so it
 * withholds every USER_SECRET_FIELDS entry, and for the integration objects (USER_SUBFIELD_REDACTED_FIELDS)
 * only their secret sub-paths, because the client reads their status from live pushes (the Atlassian
 * reconnect toast). The dotted `signupGrant.blocked` withholds an admin's grant block without hiding the
 * rest of signupGrant, which the credits UI reads.
 *
 * adminsettings: every signed-in user may subscribe to a few settings (server-utils auth/ability.ts), and a
 * row can carry the temporary-change marker, which names the admin who set it. Only a subscriber who can
 * manage settings receives it, matching GET /api/settings/fetch.
 */
/** Quest fields no session viewer should see, the owner included; see the quests note above. */
const QUEST_SERVER_ONLY_FIELDS = CHAT_MESSAGE_WITHHELD_FIELDS;

const SUBFIELD_REDACTED_USER_FIELDS: ReadonlySet<string> = new Set(USER_SUBFIELD_REDACTED_FIELDS);
const USER_WITHHELD_PATHS = [
  ...USER_SECRET_FIELDS.filter(field => !SUBFIELD_REDACTED_USER_FIELDS.has(field)),
  ...USER_SECRET_SUBFIELD_PATHS,
  'signupGrant.blocked',
];

/** Invite fields no subscriber may see, and those only a platform admin may; see the invites note above. */
const INVITE_SECRET_FIELDS = ['token'] as const;
const INVITE_ADMIN_ONLY_FIELDS = ['recipients', 'typedRecipients'] as const;

export type FieldLimitOptions = {
  /** Passed in rather than hardcoded so a collection rename can't silently drop the exclusion. */
  questCollectionName: string;
  sessionCollectionName: string;
  organizationCollectionName: string;
  inviteCollectionName: string;
  adminSettingsCollectionName: string;
  /** The subscribed session belongs to the caller (see the quests note above). */
  isQuestOwner?: boolean;
  /** Caller is a platform admin. */
  isPlatformAdmin?: boolean;
  /** The query is pinned to a verified org whose roster the caller administers (canAdministerOrganization). */
  administersOrganization?: boolean;
  /** The query is pinned to a verified org whose credits the caller may read (canViewOrgMemberCredits). */
  canViewMemberCredits?: boolean;
  /** The query is pinned to a verified org whose members or roles the caller manages (canViewOrgRoleDetails). */
  canViewRoleDetails?: boolean;
  /** Caller holds the settings:manage admin permission. */
  canManageSettings?: boolean;
};

export function resolveFieldLimits(
  collectionName: string,
  {
    questCollectionName,
    sessionCollectionName,
    organizationCollectionName,
    inviteCollectionName,
    adminSettingsCollectionName,
    isQuestOwner = false,
    isPlatformAdmin = false,
    administersOrganization = false,
    canViewMemberCredits = false,
    canViewRoleDetails = false,
    canManageSettings = false,
  }: FieldLimitOptions
): Record<string, boolean> | undefined {
  if (collectionName === 'users') {
    return Object.fromEntries(USER_WITHHELD_PATHS.map(path => [path, false]));
  }
  if (collectionName === questCollectionName) {
    const excluded = [
      ...(isQuestOwner ? [] : [...OWNER_ONLY_PROMPT_META_PROJECTION_PATHS, ...OWNER_ONLY_CHAT_MESSAGE_FIELDS]),
      ...QUEST_SERVER_ONLY_FIELDS,
    ];
    return Object.fromEntries(excluded.map(path => [path, false]));
  }
  if (collectionName === sessionCollectionName) {
    return Object.fromEntries(
      [...SERVER_OWNED_SESSION_FIELDS, ...SERVER_OWNED_SESSION_ORIGIN_FIELDS.map(f => `origin.${f}`)].map(path => [
        path,
        false,
      ])
    );
  }
  if (collectionName === organizationCollectionName) {
    const excluded = [
      ...ORGANIZATION_SECRET_FIELDS,
      ...(isPlatformAdmin ? [] : ORGANIZATION_OWNER_ONLY_FIELDS),
      // Mirrors toSafeOrganization's member view. A per-query projection cannot keep one row, so
      // the credit and contact fields are withheld on every row (the budget notice reads its own
      // row over REST).
      ...(isPlatformAdmin || administersOrganization
        ? []
        : [
            ...ORGANIZATION_ADMINISTRATOR_ONLY_FIELDS.filter(field => field !== 'budgetAlerts'),
            ...ORGANIZATION_MEMBER_CONTACT_FIELDS,
          ]),
      ...(isPlatformAdmin || canViewMemberCredits ? [] : ['budgetAlerts', ...ORGANIZATION_MEMBER_CREDIT_FIELDS]),
      ...(isPlatformAdmin || canViewRoleDetails ? [] : ORGANIZATION_CUSTOM_ROLE_DETAIL_FIELDS),
    ];
    return Object.fromEntries(excluded.map(field => [field, false]));
  }
  if (collectionName === inviteCollectionName) {
    const excluded = [...INVITE_SECRET_FIELDS, ...(isPlatformAdmin ? [] : INVITE_ADMIN_ONLY_FIELDS)];
    return Object.fromEntries(excluded.map(field => [field, false]));
  }
  if (collectionName === adminSettingsCollectionName && !canManageSettings) {
    return { [TEMPORARY_SETTING_FIELD]: false };
  }
  return undefined;
}

const FILTER_COMBINATORS = new Set(['$and', '$or', '$nor']);

/**
 * Field paths in a subscription filter that touch a path `fieldLimits` withholds. A projection only
 * hides a value from the payload; the filter still runs against the full document, so matching on
 * a withheld field (a range on `recipients.pending`, say) would let a subscriber read it back one
 * comparison at a time from which documents arrive. Two paths touch when either is a dotted prefix
 * of the other, which also covers a literal sub-document or `$elemMatch` on a parent field.
 */
export function findWithheldFilterPaths(filter: unknown, fieldLimits: Record<string, boolean> | undefined): string[] {
  const withheld = Object.entries(fieldLimits ?? {})
    .filter(([, keep]) => !keep)
    .map(([path]) => path);
  if (!withheld.length) return [];

  const normalize = (path: string) =>
    path
      .split('.')
      .filter(segment => !/^\d+$/.test(segment))
      .join('.');
  const touches = (key: string) => {
    const path = normalize(key);
    return withheld.some(field => field === path || field.startsWith(`${path}.`) || path.startsWith(`${field}.`));
  };
  const found: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (FILTER_COMBINATORS.has(key)) walk(value);
      else if (!key.startsWith('$') && touches(key)) found.push(key);
    }
  };
  walk(filter);
  return found;
}
