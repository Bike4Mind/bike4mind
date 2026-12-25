import { defineEndpoint } from '../defineEndpoint';
import { EXAMPLE_FILE_ID, EXAMPLE_SESSION_ID } from '../exampleIds';
import { ApiKeyScope } from '../../types/entities/UserApiKeyTypes';
// Specific files, not the barrel (`../../schemas`) - see the note in tools.contract.ts.
import { EditImageRequestBodySchema } from '../../llm';
import { ApiErrorSchema, BillingOrganizationForbiddenErrorSchema, FREE_TIER_FORBIDDEN_NOTE } from '../../schemas/chat';
import {
  BILLING_ORGANIZATION_FORBIDDEN_DESCRIPTION,
  BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION,
} from '../../schemas/billingOrganization';

import { ImageQuestSchema } from '../../schemas/imageApi';
import { IMAGE_QUEST_ROUTES_DEPRECATION, imageQuestPollResult } from './imageGeneration.contract';
import {
  GENERATION_CALLBACK_DESCRIPTION,
  GENERATION_CALLBACK_REJECTED_DESCRIPTION,
} from '../../schemas/generationCallback';

/**
 * Contract for POST /api/v1/image-edits. `/api/ai/edit-image` serves the same
 * handler as a legacy alias, like generateImage's.
 */
export const editImageContract = defineEndpoint({
  method: 'post',
  path: '/api/v1/image-edits',
  operationId: 'editImage',
  summary: 'Edit an image',
  description:
    'Queues an edit of an existing image and returns the quest that will carry the result, before the ' +
    'render runs. Poll `GET /api/v1/quests/{id}` until `status` is `"done"` (see the `editImage200PollResult` ' +
    'schema). `image` is the URL of the source image; `fabFileIds` must name at least one file except on FLUX.2 and FLUX 3 models, ' +
    'which edit from the prompt with no mask and reject `fabFileIds` with a 400; elsewhere the first is ' +
    'the inpainting mask. `referenceImageFabFileIds` adds reference images after the ' +
    'source image, so the mask always applies to the source: up to 15 on gpt-image models, 7 on FLUX.2 ' +
    'models other than klein, 3 on FLUX.2 klein, and 9 on FLUX 3 (the source takes one input slot). Sending any ' +
    "with another model, or more than the model's limit, is rejected with a 400 rather than ignored; more " +
    'than 15 ids fails schema validation with a 422. Both id fields take ids ' +
    'from `POST /api/v1/files`: upload each file, poll `GET /api/v1/files/{id}` until `moderation_status` ' +
    'is `clean`, then pass its `id`. An id that is not yet `clean` fails the edit on the polled quest. ' +
    '`image` takes a URL rather than an id, so a source uploaded the same way is passed as its ' +
    '`download_url`, which must still be unexpired when the render runs. The edited image is not a file ' +
    'id: read it from `files[].url` on the polled quest, not from `GET /api/v1/files/{id}`. ' +
    '`seed` makes an edit reproducible on BFL models that support seeds; FLUX 3 Image (not Klein), gpt-image and Gemini ignore it. ' +
    '`edit_regions` carries region-edit bounding boxes: each entry has a `prompt` and a ' +
    '`bbox` of `[y_min, x_min, y_max, x_max]` in normalised [0, 1] coordinates (BFL convention, ' +
    'vertical axis first). At most 8 regions per request. Accepted on FLUX 3 models only ' +
    '(non-FLUX-3 → 400); schema-validated on ingress (422 on bad coordinates / degenerate boxes / ' +
    "over-cap count, or a box that collapses after rounding to the 0-1000 grid), then converted to BFL's " +
    'prompt-inline edit layout (`from`, `src_bbox`, `tgt_bbox`, `desc`) before provider submission. ' +
    'Credits are checked when ' +
    'the render runs, so insufficient credits arrive on the polled quest rather than as a 422. A `run` budget ' +
    'is checked before queueing as well, so a run with too little left is usually a synchronous 422 ' +
    '(`errorCode: "run_budget_exhausted"`). ' +
    '`organization_id` is accepted as an alias of `organizationId`, for callers used to the snake_case ' +
    'video and music bodies; `null` bills the personal account. ' +
    '`POST /api/ai/edit-image` is a legacy alias of this endpoint. Authenticate with an API key ' +
    '(`b4m_live_`) or a JWT.\n\n' +
    GENERATION_CALLBACK_DESCRIPTION,
  tags: ['Images'],
  deprecated: IMAGE_QUEST_ROUTES_DEPRECATION,
  auth: 'apiKeyOrJwt',
  scopes: [ApiKeyScope.AI_GENERATE],
  request: EditImageRequestBodySchema,
  requestExample: {
    prompt: 'replace the sky with a starry night',
    model: 'gpt-image-1',
    sessionId: EXAMPLE_SESSION_ID,
    image: 'https://example.com/source.png',
    fabFileIds: [EXAMPLE_FILE_ID],
  },
  responses: {
    200: {
      description:
        'Edit queued - NOT a finished render. The body is the quest itself, with no images yet; its ' +
        'outcome arrives on `GET /api/v1/quests/{id}`.',
      schema: ImageQuestSchema,
      pollResult: imageQuestPollResult,
    },
    400: {
      description:
        `\`fabFileIds\` is empty on a model other than FLUX.2 or set on a FLUX.2 model, ` +
        `\`referenceImageFabFileIds\` is set for a model that ` +
        `does not accept them or exceeds its limit, or the ` +
        `${GENERATION_CALLBACK_REJECTED_DESCRIPTION} ${BILLING_ORGANIZATION_STALE_KEY_DESCRIPTION}`,
      schema: ApiErrorSchema,
    },
    403: {
      description:
        `The API key lacks the \`ai:generate\` scope, or ${BILLING_ORGANIZATION_FORBIDDEN_DESCRIPTION} ` +
        `Naming a billing organization other than the account the \`run\` bills is also a \`403\` with that errorCode. ${FREE_TIER_FORBIDDEN_NOTE}`,
      schema: BillingOrganizationForbiddenErrorSchema,
    },
    404: {
      description:
        'The session, or the quest being retried, does not exist or is not accessible to the caller. A ' +
        'nonexistent billing `organizationId` is `404` only for an admin caller; for anyone else, an ' +
        'invalid or inaccessible `organizationId` is `403` instead. A `run` that does not exist or that ' +
        'another user or billing owner minted is `404` (`errorCode: "run_not_found"`).',
      schema: ApiErrorSchema,
    },
    422: {
      description:
        'The body is malformed, `edit_regions` has an out-of-range coordinate or degenerate box, or it names the billing organization ambiguously. Both `organizationId` and ' +
        '`organization_id` sent with different values is a `422`; so is an empty or blank value for either ' +
        '(a blank is never treated as an omission, which would bill a different payer), and so is any other ' +
        'billing-org-shaped key such as `billing_org_id` or `payerOrgId`, which would otherwise be stripped ' +
        "and silently bill the caller's home organization. A `run` whose budget cannot cover the " +
        'edit is `422` with `errorCode: "run_budget_exhausted"`.',
      schema: ApiErrorSchema,
    },
    429: {
      description:
        'Rate limit exceeded, or the free-tier daily allowance is used up (`errorCode: "daily_free_limit_reached"`).',
      schema: ApiErrorSchema,
      headers: { 'Retry-After': 'Seconds to wait before retrying.' },
    },
  },
  // Served by baseApi, so apiKeyRateLimit sets the windowed X-RateLimit-* headers.
  emitsRateLimitHeaders: true,
  codeSample: {
    authToken: 'b4m_live_<key>',
    streaming: false,
    body: {
      prompt: 'replace the sky with a starry night',
      model: 'gpt-image-1',
      sessionId: EXAMPLE_SESSION_ID,
      image: 'https://example.com/source.png',
      fabFileIds: [EXAMPLE_FILE_ID],
    },
  },
});
