export const API_KEY_USER_CAP_ERROR_CODE = 'api_key_user_cap';
export const API_KEY_TRUST_REQUIRED_ERROR_CODE = 'api_key_trust_required';
export const ACCOUNT_TRUST_REQUIRED_ERROR_CODE = 'account_trust_required';
export const AGENT_LIMIT_REACHED_ERROR_CODE = 'agent_limit_reached';
export const INSTRUCTION_LIMIT_REACHED_ERROR_CODE = 'instruction_limit_reached';
export const UNKNOWN_MODEL_ERROR_CODE = 'unknown_model';
export const MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE = 'model_requires_subscription';
export const FREE_QUEST_LIMIT_REACHED_ERROR_CODE = 'free_quest_limit_reached';
export const BILLING_ORGANIZATION_MISMATCH_ERROR_CODE = 'billing_organization_mismatch';
export const REQUEST_TIMEOUT_ERROR_CODE = 'request_timeout';
export const TOKEN_RATE_LIMIT_EXCEEDED_ERROR_CODE = 'token_rate_limit_exceeded';
export const CONCURRENCY_LIMIT_EXCEEDED_ERROR_CODE = 'concurrency_limit_exceeded';
export const VOICE_CAPACITY_REACHED_ERROR_CODE = 'voice_capacity_reached';
export const VOICE_PROVIDER_UNAVAILABLE_ERROR_CODE = 'voice_provider_unavailable';
export const VOICE_USER_LIMIT_ERROR_CODE = 'voice_user_limit';
export const VOICE_FREE_PAUSED_ERROR_CODE = 'voice_free_paused';
export const VOICE_FREE_DAILY_LIMIT_ERROR_CODE = 'voice_free_daily_limit';
export const API_KEY_RATE_LIMIT_EXCEEDED_ERROR_CODE = 'api_key_rate_limit_exceeded';
export const API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE = 'api_key_daily_limit_exceeded';
export const OUTPUT_BUDGET_EXHAUSTED_ERROR_CODE = 'output_budget_exhausted';
export const USAGE_RECORDING_UNCONFIRMED_ERROR_CODE = 'usage_recording_unconfirmed';
export const DAILY_FREE_LIMIT_REACHED_ERROR_CODE = 'daily_free_limit_reached';
export const UPGRADE_REQUIRED_ERROR_CODE = 'upgrade_required';
export const SPEND_FROZEN_ERROR_CODE = 'spend_frozen';
export const ACCOUNT_SUSPENDED_ERROR_CODE = 'account_suspended';
export const API_KEY_EXPIRED_ERROR_CODE = 'api_key_expired';
export const RUN_NOT_FOUND_ERROR_CODE = 'run_not_found';
export const ORG_MODEL_NOT_ALLOWED_ERROR_CODE = 'org_model_not_allowed';
export const ORG_TOOL_NOT_ALLOWED_ERROR_CODE = 'org_tool_not_allowed';
export const NOTEBOOK_NOT_OWNED_ERROR_CODE = 'notebook_not_owned';
export const PROJECT_NOT_FOUND_ERROR_CODE = 'project_not_found';
export const RUN_BUDGET_EXHAUSTED_ERROR_CODE = 'run_budget_exhausted';
export const RUN_BUDGET_NOT_RAISED_ERROR_CODE = 'run_budget_not_raised';
export const MCP_ACTION_REPLACED_ERROR_CODE = 'action_replaced';
export const PENDING_ACTION_EXPIRED_ERROR_CODE = 'action_expired';
export const PENDING_ACTION_ALREADY_RESOLVED_ERROR_CODE = 'action_already_resolved';
export const BRIEF_QUESTION_CLOSED_ERROR_CODE = 'question_closed';
export const BRIEF_DECISION_CLOSED_ERROR_CODE = 'decision_closed';
export const END_USER_ID_NOT_ALLOWED_ERROR_CODE = 'end_user_id_not_allowed';
export const INVALID_END_USER_ID_ERROR_CODE = 'invalid_end_user_id';
export const FUNCTION_REVIEW_REQUIRED_ERROR_CODE = 'review_required';
export const PUBLIC_SHARING_BLOCKED_ERROR_CODE = 'public_sharing_blocked';
export const EXTERNAL_SHARING_BLOCKED_ERROR_CODE = 'external_sharing_blocked';
export const BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE = 'billing_organization_unavailable';
export const EXPOSURE_CEILING_EXCEEDED_ERROR_CODE = 'exposure_ceiling_exceeded';

/**
 * The one enumerated vocabulary for the `errorCode` field on a public error body
 * (CONVENTIONS.md section 1, "One error-code vocabulary").
 *
 * Every classifier any endpoint emits lives here. Per-surface tuples narrow this
 * one - `QUEST_ERROR_CODES` for the SSE frame, `TTS_ERROR_CODES` for the audio
 * routes - and each declares `satisfies readonly ApiErrorCode[]`, so adding a code
 * to a narrower tuple without adding it here fails the build. That compiler link
 * is the whole point: the codes were two parallel unions sharing a field name
 * until they were folded together, and nothing structural stopped them drifting.
 *
 * Deliberately a leaf module with no imports: it is pulled in by contracts,
 * schemas, and `types/entities`, and any import here risks a cycle through the
 * barrel. Adding a classifier means adding it to this tuple, not inventing a
 * local one.
 */
export const API_ERROR_CODES = [
  /** The user must revoke an active API key or wait for one to expire before minting another. */
  API_KEY_USER_CAP_ERROR_CODE,
  /** The account is not yet trusted to mint (more) API keys; remediation is verifying email, waiting, purchasing or admin approval. */
  API_KEY_TRUST_REQUIRED_ERROR_CODE,
  /** The account is not yet trusted for outbound actions (email, invites, tools, publishing); remediation is verifying email, waiting, purchasing or admin approval. */
  ACCOUNT_TRUST_REQUIRED_ERROR_CODE,
  /** The credential is valid but its owner's account is suspended; the body carries `suspension` (category, terms, appeal). Not retryable. */
  ACCOUNT_SUSPENDED_ERROR_CODE,
  /** The secret is a real MCP key past its `expiresAt`; the body may carry `renewal.renew_url`. Remediation is minting a replacement key. */
  API_KEY_EXPIRED_ERROR_CODE,
  /** An admin paused new metered spend for the user, organization or API key; the body carries `frozenScope` and `frozenAt`, never the reason. Not retryable. */
  SPEND_FROZEN_ERROR_CODE,
  /** The user owns as many agents as their tier allows; remediation is deleting one or upgrading. */
  AGENT_LIMIT_REACHED_ERROR_CODE,
  /** The user keeps as many standing assistant instructions as allowed; remediation is removing one. */
  INSTRUCTION_LIMIT_REACHED_ERROR_CODE,
  /** The caller cannot afford the request; remediation is buying credits. */
  'insufficient_credits',
  /** The owner is solvent but this key hit its admin-set ceiling; remediation is raising the cap. */
  'spend_cap_exceeded',
  /** A platform-paid admin assistant turn hit an admin AI budget limit; remediation is waiting for it to reset. */
  'admin_ai_budget_exhausted',
  /** A platform-owned data lake used up its monthly research budget; nothing is debited from anyone. A scheduled tick skips and retries later. */
  'platform_budget_exhausted',
  /** A free-tier user spent their daily credit allowance; remediation is waiting for UTC midnight or upgrading. */
  DAILY_FREE_LIMIT_REACHED_ERROR_CODE,
  /** WE have no usable key for the provider. Do not confuse with the next one. */
  'provider_not_configured',
  /** The provider REFUSED the key we sent. */
  'provider_rejected',
  /** The `model` is not one this caller can use; remediation is choosing an id from GET /api/v1/models. */
  UNKNOWN_MODEL_ERROR_CODE,
  /** The free-tier rule of the feature refuses the model or the API key call; remediation is a paid plan, or another model unless `reason` says API keys need one. */
  MODEL_REQUIRES_SUBSCRIPTION_ERROR_CODE,
  /** No longer raised: kept because quests that settled before the in-chat QuestMaster plan was retired carry it. */
  FREE_QUEST_LIMIT_REACHED_ERROR_CODE,
  /** An organization-billed API key named a different billing organization; remediation is omitting it. */
  BILLING_ORGANIZATION_MISMATCH_ERROR_CODE,
  /** A blocking request ran past its server-side deadline; the turn was ended and the body names it for polling. */
  REQUEST_TIMEOUT_ERROR_CODE,
  /** The account's completions used up its tokens-per-minute allowance; a 429 with Retry-After. */
  TOKEN_RATE_LIMIT_EXCEEDED_ERROR_CODE,
  /** The account already has as many completions in flight as it may; a 429, retry once one finishes. */
  CONCURRENCY_LIMIT_EXCEEDED_ERROR_CODE,
  /** The key used up its requests-per-minute allowance; a 429 with Retry-After. */
  API_KEY_RATE_LIMIT_EXCEEDED_ERROR_CODE,
  /** The key used up its requests-per-day allowance; a 429 with Retry-After, and upgradeUrl when paying lifts it. */
  API_KEY_DAILY_LIMIT_EXCEEDED_ERROR_CODE,
  /** A reasoning model spent the caller's whole `max_tokens` thinking; remediation is raising it or omitting it. */
  OUTPUT_BUDGET_EXHAUSTED_ERROR_CODE,
  USAGE_RECORDING_UNCONFIRMED_ERROR_CODE,
  /** A 426: the declared X-Client-Version is below the minimum set for that X-Client-Name; remediation is upgrading the client. */
  UPGRADE_REQUIRED_ERROR_CODE,
  /** A 404: the completion's `run` (or the run whose usage is read) was not created by this user and billing owner, or does not exist; mint one with POST /api/v1/completion-runs. */
  RUN_NOT_FOUND_ERROR_CODE,
  /** A 403: the caller's organization policy does not allow this model; remediation is a model from GET /api/v1/models. */
  ORG_MODEL_NOT_ALLOWED_ERROR_CODE,
  /** A 403: the request names a built-in tool the caller's organization policy does not allow. */
  ORG_TOOL_NOT_ALLOWED_ERROR_CODE,
  /** A 403: a call made with an MCP key named a notebook the caller does not own; omit it to start a new one. */
  NOTEBOOK_NOT_OWNED_ERROR_CODE,
  /** A 404: a turn named a `project_id` that does not exist, was deleted or that the caller cannot read; the three are one answer on purpose. */
  PROJECT_NOT_FOUND_ERROR_CODE,
  /** A 422: the completion's `run` has no budget left for it; remediation is raising the run budget (POST /api/v1/completion-runs/{runId}/budget), not buying credits. */
  RUN_BUDGET_EXHAUSTED_ERROR_CODE,
  /** A 409: a run budget change that is not a raise - the new budget is not above the current one, or the run was minted without one. */
  RUN_BUDGET_NOT_RAISED_ERROR_CODE,
  /** A 403: evaluation runs are not enabled for this account by the deployment. Not retryable. */
  'evaluation_not_enabled',
  /** A 409: an evaluation run already exists for this owner and rootSessionId with different limits or models. */
  'evaluation_identity_conflict',
  /** A 409: this evaluation requestId already has a receipt; recover it from GET /api/v1/completion-runs/{runId}/evaluation. */
  'evaluation_request_exists',
  /** A 409: another evaluation receipt on the run is pending or unknown; recover it before admitting more. */
  'evaluation_receipt_outstanding',
  /** A 422: the evaluation run's provider budget, token or request limit is used up, or the model is not in its limits. */
  'evaluation_budget_exhausted',
  /** A 409: the pending action the caller answered was replaced by a newer one; review the new one. */
  MCP_ACTION_REPLACED_ERROR_CODE,
  /** A 409: the pending action lapsed before it was answered; it is cleared and the agent must ask again. */
  PENDING_ACTION_EXPIRED_ERROR_CODE,
  /** A 409: the pending action was already approved, denied or cleared (including by a replayed request). */
  PENDING_ACTION_ALREADY_RESOLVED_ERROR_CODE,
  /** A 409: the brief question was already replied to, or the conversation moved past it; nothing was sent. */
  BRIEF_QUESTION_CLOSED_ERROR_CODE,
  /** A 409: the brief follow-up decision was already approved or dismissed; nothing changed. */
  BRIEF_DECISION_CLOSED_ERROR_CODE,
  // Video generation (POST /api/v1/video-generations). Must stay in sync with VIDEO_GENERATION_API_ERROR_CODES.
  'unsupported_duration',
  'unsupported_aspect_ratio',
  'unsupported_resolution',
  'unsupported_mode',
  'missing_input_image',
  'unexpected_input_image',
  'unsupported_input_role',
  'unsupported_audio_option',
  'unsupported_keyframes',
  'invalid_keyframes',
  'unsupported_draft',
  'invalid_request',
  'model_disabled',
  'model_unavailable',
  'input_image_not_found',
  // Video job failure classifiers on the polled job resource; see VIDEO_JOB_PUBLIC_ERROR_CODES.
  'content_blocked',
  'provider_timeout',
  'provider_error',
  'region_unavailable',
  'output_too_large',
  'cancelled',
  'idempotency_key_reused',
  'invalid_idempotency_key',
  // Music generation (POST /api/v1/music-generations). Must stay in sync with MUSIC_GENERATION_API_ERROR_CODES;
  // the codes it shares with video are listed above.
  'unsupported_lyrics',
  'unsupported_vocals',
  'lyrics_with_instrumental',
  'lyrics_too_long',
  /** A cancel that arrived after the provider started (and so billed) the song; returned with a 409. */
  'not_cancellable',
  // Scene compositions (POST /api/v1/scene-compositions). Must stay in sync with SCENE_COMPOSITION_API_ERROR_CODES;
  // the codes it shares with video and music are listed above.
  /** A 404: an input file id is not one of the caller's readable files. */
  'input_file_not_found',
  // Image jobs (POST /api/v1/image-jobs). Must stay in sync with IMAGE_JOB_API_ERROR_CODES; the codes it shares with
  // video and music are listed above.
  'missing_input',
  'unexpected_input',
  'too_many_inputs',
  'unsupported_size',
  'unsupported_quality',
  'unsupported_style',
  'unsupported_output_format',
  'unsupported_output_count',
  'unsupported_transparent_background',
  'unsupported_seed',
  'unsupported_edit_regions',
  'unsupported_input_image',
  // Decisions (POST /api/v1/decisions); see DECISIONS_ERROR_CODES.
  /** The provider stayed overloaded or timed out through our one retry; the response carries Retry-After. */
  'provider_overloaded',
  /** The input exceeded the model's context window, as reported by the provider. */
  'context_length_exceeded',
  /** A request exceeded a per-model cap; `param` names the field and the message names the cap. */
  'limit_exceeded',
  /** The model cannot accept this input type (e.g. an image on a text-only model). */
  'unsupported_input',
  // Storage refusals on an upload; see STORAGE_ERROR_CODES.
  /** The upload would take the user's total storage past their limit; remediation is freeing space. */
  'storage_limit_exceeded',
  /** The upload is larger than the organization's storage limit. */
  'org_storage_limit_exceeded',
  /** The file is larger than the platform's per-file size limit. */
  'file_too_large',
  // Completions request errors (POST /api/ai/v1/completions).
  /** The selected model cannot continue a final assistant message. */
  'assistant_prefill_unsupported',
  /** A tool search server tool, `tool_reference` or tool search block was sent for a model that cannot serve it here. */
  'tool_search_unsupported',
  /** Every tool had `defer_loading: true` and no server tool was sent, so nothing would be loaded. */
  'all_tools_deferred',
  /** A deferred tool also carried `cache_control`, which the provider rejects. */
  'deferred_tool_cache_control',
  /** A `tool_reference` named a tool that is not in the request's `tools`. */
  'unknown_tool_reference',
  /** A `tool_addition` / `tool_removal` system message was sent for a model that cannot serve it here. */
  'tool_changes_unsupported',
  /** A tool change message was malformed or sat where the provider does not accept one. */
  'invalid_tool_change',
  // AI routes that take `end_user_id` (completions, TTS).
  /** `end_user_id` was sent on a credential other than an API key holding `ai:end-user-id`. */
  END_USER_ID_NOT_ALLOWED_ERROR_CODE,
  /** `end_user_id` was not 1-64 characters of letters, digits, `_`, `:` and `-`. */
  INVALID_END_USER_ID_ERROR_CODE,
  // Skill Market import conflicts (POST /api/v1/skills/market/listings/{id}/import); see
  // SKILL_MARKET_IMPORT_ERROR_CODES in schemas/skillMarketPublic.ts.
  /** A newer version was approved since the one the caller reviewed. */
  'version_changed',
  /** The caller edited their imported copy since importing it; retry with `overwrite`. */
  'local_changes',
  /** The caller already has a skill with that name; retry with another `name`. */
  'name_taken',
  // Skill Market version-submit conflicts (POST /api/v1/skills/market/listings/{id}/versions); see
  // SKILL_MARKET_SUBMIT_ERROR_CODES in schemas/skillMarketPublic.ts.
  /** The live version was submitted by someone else and is not the one the submission was based on; retry with `overwrite`. */
  'stale_base',
  /** Another person's version is waiting for review and this submission would replace it; retry with `overwrite`. */
  'pending_by_other',
  // Slack posting (POST /api/v1/slack/messages); see SLACK_MESSAGE_ERROR_CODES in schemas/slackMessagesApi.ts.
  /** The Bike4Mind bot is not a member of the channel; remediation is inviting it (`/invite @<bot name>`). */
  'slack_bot_not_in_channel',
  /** The channel is archived, so nothing can be posted to it. */
  'slack_channel_archived',
  /** The channel restricts who may post or where (announcement-only or thread-only), and refused the bot. */
  'slack_channel_restricted',
  /** A 403 on a function call: the function was shared with the caller, who has not allowed it (or withdrew it). */
  FUNCTION_REVIEW_REQUIRED_ERROR_CODE,
  /**
   * A 403 on publishing: an organization the page is bound to, one its owner belongs to, or the API key's
   * billing organization blocks public links.
   */
  PUBLIC_SHARING_BLOCKED_ERROR_CODE,
  /** A 403 on publishing: such an organization only allows sharing with members and approved email domains. */
  EXTERNAL_SHARING_BLOCKED_ERROR_CODE,
  /** A 400: the organization an org-billed API key bills no longer exists; remediation is re-minting the key. */
  BILLING_ORGANIZATION_UNAVAILABLE_ERROR_CODE,
  /**
   * A 403 on a skill or Skill Market write: it would reach people beyond the API key's exposure ceiling, or it
   * withdraws a listing, which a key with a ceiling never does. Remediation is the browser or a wider key.
   */
  EXPOSURE_CEILING_EXCEEDED_ERROR_CODE,
  /** A 503 on starting a voice call: every voice call slot on the platform (or the free-account share) is in use; retry shortly. */
  VOICE_CAPACITY_REACHED_ERROR_CODE,
  /** A 503 on starting a voice call: the voice provider refused or failed to open the conversation; retry shortly. */
  VOICE_PROVIDER_UNAVAILABLE_ERROR_CODE,
  /** A 403 on starting a voice call: the caller already has as many voice calls open as one account may; end one first. */
  VOICE_USER_LIMIT_ERROR_CODE,
  /**
   * A 403 on starting a voice call: free accounts may not start voice calls until the voice plan's minutes reset;
   * paid accounts are unaffected. Remediation is upgrading or waiting for the next plan cycle.
   */
  VOICE_FREE_PAUSED_ERROR_CODE,
  /**
   * A 429 on starting a voice call: the free account has used its voice minutes for the UTC day; paid accounts
   * are unaffected. Remediation is upgrading or waiting for the next UTC midnight (`Retry-After`).
   */
  VOICE_FREE_DAILY_LIMIT_ERROR_CODE,
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
