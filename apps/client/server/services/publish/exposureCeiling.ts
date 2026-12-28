import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import {
  VISIBILITY_ORDER,
  isAgentUpdatePermissionLive,
  type ApiKeyExposureCeiling,
  type NeedsConfirmationResponseSchema,
  type PublishVisibility,
} from '@bike4mind/common';
import {
  liveShareTokens,
  mcpConfirmationRepository,
  type McpConfirmation,
  type McpConfirmationOperation,
} from '@bike4mind/database';
import { ConflictError, HTTPError } from '@bike4mind/server-utils/utils/errors';
import type { PublicationCredential } from './organizationPolicy';
import { absolutePublishUrl } from './publishedPageUrl';

/**
 * The exposure ceiling of an API key (`IUserApiKey.exposureCeiling`, set by a human at mint): the widest
 * audience the key may open a page to on its own. An action above it, and every unpublish, is frozen as an
 * McpConfirmation and answered `202 needs_confirmation`; the owner approves it from a browser session and
 * executeMcpConfirmation.ts replays it through the same service with `credential.confirmation` set.
 *
 * Each publish service calls {@link enforceExposureCeiling} once it knows the before and after state and
 * before it writes anything or counts the publish allowance. Sessions and keys without a ceiling pass.
 */

export type ExposureOperation = McpConfirmationOperation;

const ALWAYS_CONFIRM: ReadonlySet<ExposureOperation> = new Set(['unpublish', 'unpublishStored']);

/**
 * What the page's standing agent permission (`agentUpdatePermission`) can cover: content and comments on an
 * existing page. Unpublish, settings changes, share links and first publishes always ask.
 */
const STANDING_PERMISSION_OPERATIONS: ReadonlySet<ExposureOperation> = new Set([
  'finalize',
  'republishStored',
  'restore',
  'createComment',
  'updateComment',
]);

export const CONFIRMATION_STALE_ERROR_CODE = 'confirmation_stale';

/** Ranks the ceiling on the visibility ladder, so an `organization` ceiling admits `project`. */
export function exceedsExposureCeiling(to: PublishVisibility, ceiling: ApiKeyExposureCeiling): boolean {
  return VISIBILITY_ORDER.indexOf(to) > VISIBILITY_ORDER.indexOf(ceiling);
}

/** Who can see a page's content: anyone holding a live share link can, whatever the visibility. */
export function pageAudience(page: Parameters<typeof liveShareTokens>[0] & { visibility: string }): PublishVisibility {
  return liveShareTokens(page).length > 0 ? 'public' : (page.visibility as PublishVisibility);
}

const COMMENT_POLICY_RANK = { none: 0, restricted: 1, open: 2 } as const;

/** True when the comment policy moves toward `open`; an absent policy is `none`. */
export function opensComments(before: string | null | undefined, after: string | null | undefined): boolean {
  const rank = (p: string | null | undefined) => COMMENT_POLICY_RANK[(p ?? 'none') as keyof typeof COMMENT_POLICY_RANK];
  return rank(after) > rank(before);
}

export type ConfirmationRequiredBody = z.infer<typeof NeedsConfirmationResponseSchema>;

export function confirmUrl(id: string): string {
  return absolutePublishUrl(`/confirm/agent-action/${id}`);
}

/**
 * The action was frozen for the owner to confirm. A 2xx carried as an error so it leaves the service from
 * any depth with nothing written; errorHandler.ts answers it with the bare body, not the error envelope.
 */
export class ConfirmationRequiredError extends HTTPError {
  constructor(pending: Pick<McpConfirmation, '_id' | 'expiresAt'>) {
    const body: ConfirmationRequiredBody = {
      status: 'needs_confirmation',
      confirmation_id: pending._id,
      confirm_url: confirmUrl(pending._id),
      expires_at: pending.expiresAt.toISOString(),
    };
    super(202, 'The key owner must confirm this action', body);
    this.name = 'ConfirmationRequiredError';
  }
}

export interface ExposureCheck {
  credential?: PublicationCredential;
  userId: string;
  operation: ExposureOperation;
  publicId?: string | null;
  /**
   * The audience the action opens the page to; undefined when it widens nothing. A function is called only
   * for a key with a ceiling, so sessions and uncapped keys do no extra work.
   */
  to?: PublishVisibility | (() => PublishVisibility);
  /** For the owner's confirm page. */
  summary: { title?: string; from?: PublishVisibility };
  /**
   * The organizations an `organization`-visible page is shared with before and after the action (ids), named
   * on the confirm page. Bind both in `frozen`, so replay checks the same audience transition.
   */
  organizations?: { from?: string | null; to?: string | null };
  /**
   * JSON data: `params` the executor replays, plus the state the action must still find when it runs
   * (the page's visibility, file hashes, ...). Secrets go in hashed, never in plain text.
   */
  frozen: { params: Record<string, unknown> } & Record<string, unknown>;
  /** The allowance entry an upload already took for this action (finalize only). */
  allowanceActionId?: string;
  /**
   * The existing page as it stands before the action, for the operations its standing agent permission can
   * cover. Absent for a first publish.
   */
  page?: Parameters<typeof pageAudience>[0] & {
    visibility: string;
    ownerId: unknown;
    agentUpdatePermission?: { visibility: string; grantedBy?: string } | null;
  };
  /**
   * The action also widens the page in a way its audience does not show (opens comments, adds an embed
   * origin, changes the gating group), so the standing permission does not cover it.
   */
  widensOtherwise?: boolean;
}

/**
 * The owner let agents update this page at its current visibility, the acting key is the owner's own, and
 * the action opens the page no wider. Another user's key keeps its own ceiling whatever the owner granted.
 */
function coveredByStandingPermission(check: ExposureCheck, to: PublishVisibility): boolean {
  const { page } = check;
  if (!page || check.widensOtherwise || !STANDING_PERMISSION_OPERATIONS.has(check.operation)) return false;
  if (String(page.ownerId) !== check.userId) return false;
  if (!isAgentUpdatePermissionLive(page) || page.agentUpdatePermission?.grantedBy !== check.userId) return false;
  return VISIBILITY_ORDER.indexOf(to) <= VISIBILITY_ORDER.indexOf(pageAudience(page));
}

async function organizationNames(ids: ExposureCheck['organizations']) {
  if (!ids?.to) return {};
  const { Organization } = await import('@bike4mind/database');
  const nameOf = async (id: string) =>
    (await Organization.findById(id).select('name').lean<{ name?: string } | null>())?.name || id;
  const previous = ids.from && ids.from !== ids.to ? ids.from : null;
  const [to, from] = await Promise.all([nameOf(ids.to), previous ? nameOf(previous) : undefined]);
  return { to_organization: to, ...(from ? { from_organization: from } : {}) };
}

function freezeExposureState(state: ExposureCheck['frozen']): Record<string, unknown> {
  return JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
}

/**
 * Lets the action proceed, or freezes it and throws {@link ConfirmationRequiredError}. When the executor
 * replays an approved action, the replay must reach this check with the same operation and identical frozen
 * state, or it throws a 409 `confirmation_stale` and nothing runs.
 */
export async function enforceExposureCeiling(check: ExposureCheck): Promise<void> {
  const { credential, operation } = check;
  if (!credential) return;
  const { confirmation, exposureCeiling: ceiling } = credential;
  if (confirmation) {
    if (
      confirmation.operation !== operation ||
      !isDeepStrictEqual(confirmation.frozen, freezeExposureState(check.frozen))
    ) {
      throw new ConflictError('The page or draft changed after this action was confirmed', {
        errorCode: CONFIRMATION_STALE_ERROR_CODE,
      });
    }
    return;
  }
  if (!ceiling) return;
  const to = typeof check.to === 'function' ? check.to() : check.to;
  if (!ALWAYS_CONFIRM.has(operation) && (to === undefined || !exceedsExposureCeiling(to, ceiling))) return;
  if (to !== undefined && coveredByStandingPermission(check, to)) return;
  if (!credential.keyId) throw new Error('A credential with an exposure ceiling must name its key');

  const pending = await mcpConfirmationRepository.create({
    userId: check.userId,
    credentialKeyId: credential.keyId,
    operation,
    publicId: check.publicId ?? null,
    frozen: freezeExposureState(check.frozen),
    summary: {
      ...check.summary,
      to: to ?? check.summary.from ?? 'private',
      ...(await organizationNames(check.organizations)),
    },
    allowanceActionId: check.allowanceActionId ?? null,
  });
  throw new ConfirmationRequiredError(pending);
}
