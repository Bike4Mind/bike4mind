/** Debounce margin for model search input (ModelSelection.tsx uses a 500ms debounce). */
export const MODEL_SEARCH_DEBOUNCE_MS = 600;

/**
 * Text models the credits/timing spec measures. Also warmed by warmup.setup.ts so the
 * measured runs hit a warm ChatCompletion backend instead of eating its cold start.
 * Single source of truth - keep both consumers in sync by importing from here. Names must
 * match the model selector exactly.
 */
export const MONITORED_MODELS = ['Claude Opus 5.5', 'GPT-5.6 Sol'] as const;

/**
 * Spec-user key for the second account the notebook-export-bytes suite imports as. The round trip
 * has to cross an ownership boundary, so the suite needs two users; notebook-export-bytes.setup.ts
 * creates this one and the spec switches to it mid-test. Shared here rather than exported from the
 * setup file, which registers a setup test on import.
 */
export const NOTEBOOK_EXPORT_IMPORTER_KEY = 'notebookExportBytesImporter';

/**
 * Spec-user key for the non-admin account the skills suite switches to. The skills spec user is an
 * admin (the global share toggles are admin-only), so the non-admin share path needs a second user;
 * skills.setup.ts creates it. Shared here for the same reason as NOTEBOOK_EXPORT_IMPORTER_KEY.
 */
export const SKILLS_MEMBER_KEY = 'skillsMember';

/**
 * Spec-user keys for the Skill Market suite's team owner (its org-admin reviewer) and importer.
 * skill-market.setup.ts creates them; the spec switches to them mid-test.
 */
export const SKILL_MARKET_OWNER_KEY = 'skillMarketOwner';
export const SKILL_MARKET_IMPORTER_KEY = 'skillMarketImporter';

/**
 * Spec-user keys for the extra accounts the teams suite needs: no project authenticates as them, the
 * spec opens isolated pages for them via openPageAs. teams.setup.ts creates them.
 */
export const TEAMS_MEMBER_KEY = 'teamsMember';
export const TEAMS_MANAGER_KEY = 'teamsManager';
export const TEAMS_INVITEE_KEY = 'teamsInvitee';

/** Centralized timeout constants for E2E tests (in milliseconds). */
export const TIMEOUTS = {
  /** Short UI transitions and state settling */
  UI_SETTLE: 500,
  /** Post-operation waits for rendering */
  POST_ACTION: 2_000,
  /** Quick element state checks (button enabled, modal close) */
  ELEMENT_STATE: 5_000,
  /** Modal appearance/dismissal */
  MODAL: 8_000,
  /** Standard element visibility assertions */
  VISIBLE: 10_000,
  /** Page-level navigation and form flows */
  NAVIGATION: 15_000,
  /** Major operations: URL changes, API responses, file uploads */
  ACTION: 30_000,
  /** Default for verifyAnswers fixture */
  VERIFY_ANSWER: 50_000,
  /** Global test timeout (also set in playwright.config.ts) */
  TEST: 60_000,
  /** Spinners and loading indicators to disappear */
  LOADER_HIDDEN: 120_000,
  /** AI streaming text responses */
  AI_RESPONSE: 120_000,
  /**
   * Image generation - slower than text; the model can take several minutes under load.
   * Note: streaming "completes" (stop-generation-btn disappears) well before the image
   * actually renders, so nearly the whole generation time is spent in waitForImageResponse.
   * In CI this regularly exceeds 4 min, so the budget must cover the full generation,
   * not just the streaming phase.
   */
  IMAGE_GENERATION: 360_000,
  /** Audio generation is a synchronous provider call plus a save to Files; allow for a cold provider. */
  AUDIO_GENERATION: 90_000,
  /** Wait for MediaPlayer to set `src`; mirrors its 30 s moderation wait plus headroom. */
  AUDIO_SRC: 45_000,
  /** Browser-side wait for audio metadata before reporting a duration. */
  AUDIO_METADATA: 5_000,
  /** A queued video or music job, from submit to `succeeded`, for the cheapest model and shortest length. */
  MEDIA_JOB_RENDER: 600_000,
  /** An admin delete erases the account from a queue; the purge has taken about two minutes on staging. */
  ACCOUNT_ERASURE: 240_000,
} as const;
