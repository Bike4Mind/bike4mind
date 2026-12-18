import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'fs';
import path from 'path';
import { TIMEOUTS } from './e2e/constants';
import { prEligibleConfigProjects } from './e2e/project-selection.mjs';

const envFile = path.resolve(__dirname, '.env.e2e');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const adminAuthFile = './e2e/.auth/admin.json';

/**
 * One per-spec project. `after` names projects that must finish before this one starts, for specs that
 * cannot share a global admin setting. Stated as a type so the accepted keys are in one place; note this
 * file sits outside every tsconfig (apps/client excludes it, e2e/tsconfig covers only e2e/), so nothing
 * checks it today and a mistyped key here is still silently ignored.
 */
type SpecProject = {
  name: string;
  setupMatch: RegExp;
  testMatch: RegExp;
  auth: string;
  skipWarmup?: boolean;
  after?: string[];
};

// Per-spec projects: each spec gets its own isolated setup + test user
const specProjects: readonly SpecProject[] = [
  // notebook first — its credits tests must run before prompts can exhaust the global timeout
  {
    name: 'notebook',
    setupMatch: /(?:^|\/)notebook\.setup\.ts$/,
    testMatch: /(?:^|\/)notebook\.spec\.ts$/,
    auth: './e2e/.auth/notebook-user.json',
  },
  {
    name: 'prompts',
    setupMatch: /(?:^|\/)prompts\.setup\.ts$/,
    testMatch: /(?:^|\/)prompts\.spec\.ts$/,
    auth: './e2e/.auth/prompts-user.json',
  },
  {
    name: 'notebook-files',
    setupMatch: /(?:^|\/)notebook-files\.setup\.ts$/,
    testMatch: /(?:^|\/)notebook-files\.spec\.ts$/,
    auth: './e2e/.auth/notebook-files-user.json',
  },
  {
    name: 'projects',
    setupMatch: /(?:^|\/)projects\.setup\.ts$/,
    testMatch: /(?:^|\/)projects\.spec\.ts$/,
    auth: './e2e/.auth/projects-user.json',
  },
  {
    name: 'agents',
    setupMatch: /(?:^|\/)agents\.setup\.ts$/,
    testMatch: /(?:^|\/)agents\.spec\.ts$/,
    auth: './e2e/.auth/agents-user.json',
  },
  {
    name: 'image-gen',
    setupMatch: /(?:^|\/)image-gen\.setup\.ts$/,
    testMatch: /(?:^|\/)image-generation\.spec\.ts$/,
    auth: './e2e/.auth/image-gen-user.json',
  },
  {
    name: 'profile',
    setupMatch: /(?:^|\/)profile\.setup\.ts$/,
    testMatch: /(?:^|\/)profile\.spec\.ts$/,
    auth: './e2e/.auth/profile-user.json',
  },
  {
    name: 'tavern',
    setupMatch: /(?:^|\/)tavern\.setup\.ts$/,
    testMatch: /(?:^|\/)tavern\.spec\.ts$/,
    auth: './e2e/.auth/tavern-user.json',
  },
  {
    name: 'search',
    setupMatch: /(?:^|\/)search\.setup\.ts$/,
    testMatch: /(?:^|\/)search\.spec\.ts$/,
    auth: './e2e/.auth/search-user.json',
  },
  // Seeds its chats through the API; one test sends a single cheap prompt, so it keeps the warmup.
  {
    name: 'chat-history',
    setupMatch: /(?:^|\/)chat-history\.setup\.ts$/,
    testMatch: /(?:^|\/)chat-history\.spec\.ts$/,
    auth: './e2e/.auth/chat-history-user.json',
  },
  // Seeds its chats through the API and shares them by link or username only, so it makes no model
  // call and sends no mail.
  {
    name: 'share',
    setupMatch: /(?:^|\/)share\.setup\.ts$/,
    testMatch: /(?:^|\/)share\.spec\.ts$/,
    auth: './e2e/.auth/share-user.json',
    skipWarmup: true,
  },
  // One cheap Haiku prompt per tool; the tools reach live providers (web, weather, Wolfram, FMP).
  {
    name: 'chat-tools',
    setupMatch: /(?:^|\/)chat-tools\.setup\.ts$/,
    testMatch: /(?:^|\/)chat-tools\.spec\.ts$/,
    auth: './e2e/.auth/chat-tools-user.json',
  },
  {
    name: 'data-lake',
    setupMatch: /(?:^|\/)data-lake\.setup\.ts$/,
    testMatch: /(?:^|\/)data-lake\.spec\.ts$/,
    auth: './e2e/.auth/data-lake-user.json',
  },
  {
    name: 'skills',
    setupMatch: /(?:^|\/)skills\.setup\.ts$/,
    testMatch: /(?:^|\/)skills\.spec\.ts$/,
    auth: './e2e/.auth/skills-user.json',
  },
  // Makes no chat-model call: the publish scan's classifier runs server-side.
  {
    name: 'skill-market',
    setupMatch: /(?:^|\/)skill-market\.setup\.ts$/,
    testMatch: /(?:^|\/)skill-market\.spec\.ts$/,
    auth: './e2e/.auth/skill-market-user.json',
    skipWarmup: true,
  },
  // Makes no model call; seeds its teams through the admin grant endpoint, so no Stripe either.
  // teams-checkout.spec.ts is the Stripe half and self-skips off staging.
  {
    name: 'teams',
    setupMatch: /(?:^|\/)teams\.setup\.ts$/,
    testMatch: /(?:^|\/)teams(?:-checkout)?\.spec\.ts$/,
    auth: './e2e/.auth/teams-user.json',
    skipWarmup: true,
  },
  // Plays recorded replies only, so it makes no model call.
  {
    name: 'tutorial-basics',
    setupMatch: /(?:^|\/)tutorial-basics\.setup\.ts$/,
    testMatch: /(?:^|\/)tutorial-basics\.spec\.ts$/,
    auth: './e2e/.auth/tutorial-basics-user.json',
    skipWarmup: true,
  },
  // Plays a recorded Deep Research run only, so it makes no model call and starts no job.
  // Runs after tutorial-basics because both specs flip the global EnableCoreTutorials setting.
  {
    name: 'tutorial-deep-research',
    after: ['tutorial-basics'],
    setupMatch: /(?:^|\/)tutorial-deep-research\.setup\.ts$/,
    testMatch: /(?:^|\/)tutorial-deep-research\.spec\.ts$/,
    auth: './e2e/.auth/tutorial-deep-research-user.json',
    skipWarmup: true,
  },
  // Generates only cheap audio (one short speech clip, one sound effect); video and music stay at
  // form level. Makes no chat-model call, so it skips the AI warmup.
  {
    name: 'studio',
    setupMatch: /(?:^|\/)studio\.setup\.ts$/,
    testMatch: /(?:^|\/)studio\.spec\.ts$/,
    auth: './e2e/.auth/studio-user.json',
    skipWarmup: true,
  },
  {
    name: 'credits',
    setupMatch: /(?:^|\/)credits\.setup\.ts$/,
    // free-tier-limits rides here for the admin token from core setup; it mints its own free accounts.
    testMatch: /(?:^|\/)(?:credits|free-tier-limits)\.spec\.ts$/,
    auth: './e2e/.auth/credits-user.json',
  },
  // Byte-fidelity suite: opt-in via EXPORT_BYTES_RUN. Three tests that each wait out an async S3
  // moderation scan before the export can embed anything, so left in the default set they would
  // eat most of the suite's 30-min globalTimeout on the serial (PW_WORKERS=1) label run and fail
  // unrelated specs.
  ...(process.env.EXPORT_BYTES_RUN === 'true'
    ? [
        {
          name: 'notebook-export-bytes',
          setupMatch: /(?:^|\/)notebook-export-bytes\.setup\.ts$/,
          testMatch: /(?:^|\/)notebook-export-bytes\.spec\.ts$/,
          auth: './e2e/.auth/notebook-export-bytes-user.json',
          skipWarmup: true,
        },
      ]
    : []),
  // AI latency suites: only included when AI_LATENCY_RUN=true (e2e-ai-latency workflow)
  ...(process.env.AI_LATENCY_RUN === 'true'
    ? [
        {
          name: 'ai-latency-short-answers',
          setupMatch: /(?:^|\/)ai-latency-short-answers\.setup\.ts$/,
          testMatch: /(?:^|\/)ai-latency-short-answers\.spec\.ts$/,
          auth: './e2e/.auth/ai-latency-short-answers-user.json',
        },
        {
          name: 'ai-latency-long-answers',
          setupMatch: /(?:^|\/)ai-latency-long-answers\.setup\.ts$/,
          testMatch: /(?:^|\/)ai-latency-long-answers\.spec\.ts$/,
          auth: './e2e/.auth/ai-latency-long-answers-user.json',
        },
        {
          name: 'ai-latency-tool-prompts',
          setupMatch: /(?:^|\/)ai-latency-tool-prompts\.setup\.ts$/,
          testMatch: /(?:^|\/)ai-latency-tool-prompts\.spec\.ts$/,
          auth: './e2e/.auth/ai-latency-tool-prompts-user.json',
        },
        {
          name: 'ai-latency-intermediate-tools',
          setupMatch: /(?:^|\/)ai-latency-intermediate-tools\.setup\.ts$/,
          testMatch: /(?:^|\/)ai-latency-intermediate-tools\.spec\.ts$/,
          auth: './e2e/.auth/ai-latency-intermediate-tools-user.json',
        },
      ]
    : []),
];

const config = defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 1,
  workers: Number(process.env.PW_WORKERS) || 3,
  timeout: TIMEOUTS.TEST,
  // Inner guard that stops the run early enough for teardown and artifacts before the GitHub
  // Actions job is killed. 30 min by default; callers of .github/workflows/e2e-run.yml raise it
  // through the global_timeout_minutes input (PW_GLOBAL_TIMEOUT_MINUTES), as e2e-manual.yml does
  // for the full suite. Keep it below the caller's timeout_minutes.
  globalTimeout:
    process.env.CI && process.env.AI_LATENCY_RUN !== 'true'
      ? (Number(process.env.PW_GLOBAL_TIMEOUT_MINUTES) || 30) * 60_000
      : undefined,
  expect: { timeout: TIMEOUTS.VISIBLE },
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  outputDir: 'e2e/test-results',
  reporter: process.env.CI
    ? [
        ['./e2e/reporters/auth-error-redactor.ts'],
        ['list'],
        ['html', { open: 'never' }],
        ['json', { outputFile: 'pw-results.json' }],
      ]
    : [['./e2e/reporters/auth-error-redactor.ts'], ['list'], ['html', { open: 'never' }]],

  use: {
    baseURL: process.env.API_URL || 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    // Kept only for failing attempts; scripts/qa-report.mjs uploads it for /status.
    video: 'retain-on-failure',
  },

  projects: [
    // CSS hit-target regressions use real Joy markup without authentication or a backend.
    {
      name: 'radio-hit-target',
      testMatch: [/(?:^|\/)radio-hit-target\.spec\.tsx$/],
      use: { ...devices['Desktop Chrome'] },
    },
    // Artifact text extraction against a static paged-book fixture, without authentication or a backend.
    {
      name: 'artifact-preview-text',
      testMatch: [/(?:^|\/)artifact-preview-text\.spec\.ts$/],
      use: { ...devices['Desktop Chrome'] },
    },
    // Core setup: admin, manager, invite code (runs first)
    {
      name: 'setup-core',
      testMatch: /(?:^|\/)core\.setup\.ts$/,
    },
    // Warmup: prime Lambda containers + SSR pages using admin auth
    {
      name: 'warmup',
      testMatch: /(?:^|\/)warmup\.setup\.ts$/,
      dependencies: ['setup-core'],
      use: { storageState: adminAuthFile },
    },
    // Per-spec setup projects (each creates only its own user)
    // `skipWarmup` opts a suite out of priming the AI containers. Only for a suite that makes no
    // model call at all: warmup's AI legs are the slowest and flakiest part of it, and a suite that
    // never reaches a model pays their cost and inherits their failures for nothing.
    ...specProjects.map(({ name, setupMatch, skipWarmup }) => ({
      name: `setup-${name}`,
      testMatch: [setupMatch],
      dependencies: skipWarmup ? ['setup-core'] : ['warmup'],
    })),
    // Missing-static-asset smoke: browserless and unauthenticated - it only makes HTTP requests
    // against the base URL, so it takes no setup/auth dependency. The globalSetup still runs.
    {
      name: 'static-asset',
      testMatch: [/(?:^|\/)static-asset-404\.spec\.ts$/],
    },
    // Unauthenticated specs need core + projects user (for login credentials)
    {
      name: 'unauthenticated',
      use: { ...devices['Desktop Chrome'] },
      testMatch: [
        /(?:^|\/)auth\.spec\.ts$/,
        /(?:^|\/)existing-user-login\.spec\.ts$/,
        /(?:^|\/)signup\.spec\.ts$/,
        /(?:^|\/)mfa\.spec\.ts$/,
      ],
      dependencies: ['setup-core', 'setup-projects'],
    },
    // Referral and delegated invites: kept out of `unauthenticated` (the core deploy-gate run) because each run
    // creates a real signup and the per-IP/ASN signup caps are not skipped under E2E
    // (packages/server-utils/src/auth/signupNetworkLimits.ts). Full suite + manual run.
    {
      name: 'referrals',
      use: { ...devices['Desktop Chrome'] },
      testMatch: [/(?:^|\/)(?:referrals|delegated-invites)\.spec\.ts$/],
      dependencies: ['setup-core'],
    },
    // Launch-readiness A6.1: the signup leg on a short phone screen over a throttled link. Each run is
    // a real signup, so like referrals it stays out of the `unauthenticated` deploy gate. Chromium
    // only: the throttle goes through CDP. The spec sets the 375x667 viewport itself.
    {
      name: 'launch-readiness',
      use: { ...devices['Desktop Chrome'] },
      testMatch: [/(?:^|\/)launch-readiness-[\w-]+\.spec\.ts$/],
      dependencies: ['setup-core'],
    },
    // WebSocket token enforcement: mints its own throwaway users (revoking a token kills every
    // token that user holds), so it needs no shared auth state - only core setup.
    {
      name: 'websocket-auth',
      use: { ...devices['Desktop Chrome'] },
      testMatch: [/(?:^|\/)websocket-auth\.spec\.ts$/],
      dependencies: ['setup-core'],
    },
    // Admin setup: signs the setup admin in again. Depending on `unauthenticated` keeps it in the
    // last phase before `admin`, so the new token is minted right before the admin specs use it.
    {
      name: 'setup-admin',
      testMatch: /(?:^|\/)admin\.setup\.ts$/,
      dependencies: ['setup-core', 'unauthenticated'],
    },
    // Admin specs
    {
      name: 'admin',
      use: {
        ...devices['Desktop Chrome'],
        storageState: adminAuthFile,
      },
      dependencies: ['setup-admin'],
      testMatch: [
        /(?:^|\/)admin\.spec\.ts$/,
        /(?:^|\/)admin-access-review\.spec\.ts$/,
        /(?:^|\/)signup-grants\.spec\.ts$/,
        /(?:^|\/)admin-settings-secrets\.spec\.ts$/,
        /(?:^|\/)admin-approvals\.spec\.ts$/,
        /(?:^|\/)admin-tutorials\.spec\.ts$/,
        /(?:^|\/)oauth-logout\.spec\.ts$/,
        /(?:^|\/)oauth-authorize\.spec\.ts$/,
        /(?:^|\/)admin-oauth-client-roles\.spec\.ts$/,
        /(?:^|\/)data-lake-platform\.spec\.ts$/,
      ],
    },
    // Per-spec test projects (each depends on its own setup, plus any `after` projects)
    ...specProjects.map(({ name, testMatch, auth, after }) => ({
      name,
      use: {
        ...devices['Desktop Chrome'],
        storageState: auth,
      },
      dependencies: [`setup-${name}`, ...(after ?? [])],
      testMatch: [testMatch],
    })),
    // Model discovery for the CI full-matrix job (AI_LATENCY_RUN only). Reuses the
    // short-answers test user/auth so it sees the same modal a latency spec would.
    ...(process.env.AI_LATENCY_RUN === 'true'
      ? [
          {
            name: 'ai-latency-discover',
            use: {
              ...devices['Desktop Chrome'],
              storageState: './e2e/.auth/ai-latency-short-answers-user.json',
            },
            dependencies: ['setup-ai-latency-short-answers'],
            testMatch: [/(?:^|\/)ai-latency-discover\.spec\.ts$/],
          },
        ]
      : []),
  ],
});

if (process.env.PR_E2E === 'true' && config.projects) {
  config.projects = prEligibleConfigProjects(config.projects);
}

export default config;
