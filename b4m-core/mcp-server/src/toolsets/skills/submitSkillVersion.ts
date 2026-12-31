import { z } from 'zod';
import { objectIdSchema } from '../../ids';
import { rateLimitMessage, unexpectedStatus } from '../../rateLimit';
import { envelope, fail, ok } from '../../results';
import { defineTool } from '../../tool';
import { apiError, forbidden, SKILLS_SCOPE, skillPageUrl, str, strOrNull } from './shared';

// Must match the unchanged-content BadRequestError in apps/client/server/skillMarket/submitVersion.ts.
const UNCHANGED = 'already live or waiting for review';

interface UpstreamListing {
  id?: unknown;
  name?: unknown;
  status?: unknown;
}

interface UpstreamVersion {
  version?: unknown;
  scan_status?: unknown;
  review_status?: unknown;
  risk_tier?: unknown;
}

function summarize(review: string | null): string {
  if (review === 'pending') return 'Waiting for a reviewer. Importers keep the previous approved version until then.';
  if (review === 'rejected') return 'Rejected. The previous approved version stays live.';
  if (review === 'auto_approved' || review === 'approved' || review === 'not_required')
    return 'Live: importers are offered this version.';
  return 'Submitted. Open the listing in Bike4Mind to follow its review.';
}

export const submitSkillVersion = defineTool({
  name: 'submit_skill_version',
  title: 'Submit a Skill Market version',
  description:
    "Submits a skill's current content as the next version of its Skill Market listing; call update_skill first. " +
    'Every version is safety-scanned: a clean one goes live for everyone who can see the listing, one that needs ' +
    'a human waits for review while importers keep the previous version. The listing must already exist: publish ' +
    'it from the app first. Unchanged content is reported as up to date. A listing whose audience is beyond this ' +
    "key's exposure ceiling is refused.",
  toolset: 'skills',
  scope: SKILLS_SCOPE,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  inputSchema: {
    skill_id: objectIdSchema.describe('The skill the listing was published from, from list_skills.'),
    tags: z
      .array(z.string().regex(/^[a-z0-9-]{1,24}$/, '1-24 lowercase letters, digits or hyphens'))
      .max(5)
      .optional()
      .describe('Replaces the listing tags once the version is accepted.'),
  },
  outputSchema: envelope(
    z.object({
      listing_id: z.string(),
      listing_name: z.string(),
      outcome: z.enum(['submitted', 'up_to_date']),
      version: z.number().nullable(),
      scan_status: z.string().nullable(),
      review_status: z.string().nullable(),
      risk_tier: z.string().nullable(),
      summary: z.string(),
    })
  ),
  async handler({ skill_id, tags }, ctx) {
    const found = await ctx.transport.call('listMySkillMarketListings', { query: { source_skill_id: skill_id } });
    if (found.status === 403) return fail(forbidden(found, 'Finding the listing'));
    if (found.status !== 200) return fail(unexpectedStatus(found, 'Finding the listing'));
    const listings = ((found.json ?? {}) as { data?: UpstreamListing[] }).data ?? [];
    const live = listings.find(l => l.status !== 'withdrawn' && l.status !== 'delisted');
    if (!live) {
      return fail(
        `This skill has no live Skill Market listing. Publish it from ${skillPageUrl(ctx.baseUrl, skill_id)} ` +
          'first; this tool then submits its new versions.'
      );
    }
    const listing = { listing_id: str(live.id), listing_name: str(live.name) };

    const res = await ctx.transport.call('submitSkillMarketListingVersion', {
      params: { id: listing.listing_id },
      body: tags ? { tags } : {},
    });
    if (res.status === 400 && apiError(res, '').includes(UNCHANGED)) {
      return ok({
        ...listing,
        outcome: 'up_to_date',
        version: null,
        scan_status: null,
        review_status: null,
        risk_tier: null,
        summary: 'The listing already has this exact content, live or waiting for review. Nothing was submitted.',
      });
    }
    switch (res.status) {
      case 201:
        break;
      case 400:
        return fail(`The version was rejected: ${apiError(res, 'invalid request')}.`);
      case 403:
        return fail(forbidden(res, 'Submitting the version'));
      case 404:
        return fail(`${apiError(res, 'The listing no longer exists')}. Call list_skills to check the skill id.`);
      case 409:
        return fail(
          `${apiError(res, 'The listing refused the version.')} Resolve it on the listing in Bike4Mind; this tool ` +
            "never replaces someone else's version."
        );
      case 429:
        return fail(
          `Submitting the version was refused (submissions have an hourly and a daily cap). ${rateLimitMessage(res)}`
        );
      default:
        return fail(`Submitting the version failed with HTTP ${res.status}. Try again shortly.`);
    }
    const v = ((res.json ?? {}) as { version?: UpstreamVersion }).version ?? {};
    const review = strOrNull(v.review_status);
    return ok({
      ...listing,
      outcome: 'submitted',
      version: typeof v.version === 'number' ? v.version : null,
      scan_status: strOrNull(v.scan_status),
      review_status: review,
      risk_tier: strOrNull(v.risk_tier),
      summary: summarize(review),
    });
  },
});
