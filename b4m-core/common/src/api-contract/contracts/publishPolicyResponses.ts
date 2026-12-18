import { z } from 'zod';
import {
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
} from '../../apiErrorCodes';
import { ApiErrorSchema } from '../../schemas/chat';

/**
 * Responses shared by every route that can make a page public or mint a share link (published pages and
 * artifact publish). Raised by apps/client/server/services/publish/organizationPolicy.ts.
 */
export const PUBLISH_POLICY_ERROR_CODES = [
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
] as const;

export const PUBLISH_POLICY_403_NOTE =
  ' Making a page public, or reachable through a share link, can also be refused by an organization sharing ' +
  'policy: `errorCode: public_sharing_blocked` (the organization blocks public links) or ' +
  '`external_sharing_blocked` (it only allows sharing with members and approved email domains). With an API ' +
  "key, every organization the page owner belongs to and the key's billing organization are checked.";

export const STALE_BILLING_ORGANIZATION_400 = {
  description:
    "The organization-billed API key's organization no longer exists " +
    '(`errorCode: billing_organization_unavailable`). Re-mint the key.',
  schema: ApiErrorSchema.extend({ errorCode: z.literal(BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE) }),
} as const;
