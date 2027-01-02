# Bike4Mind Engineering Standards

In-repo engineering-standards document referenced by [CONTRIBUTING.md](./CONTRIBUTING.md). It's written for AI coding agents (Claude Code, Cursor, etc.), but the rules apply to everyone. This file covers **how to write code that fits this codebase**. For the open/closed boundary, license, CLA, secret policy, and the full PR flow, see [CONTRIBUTING.md](./CONTRIBUTING.md).

## This is a public repository

Everything committed here is public and permanent. Before you commit, ask: _"Would I be fine seeing this on the front page of Hacker News?"_

- **Never commit secrets** (API keys, tokens, connection strings, `.env`). The gitleaks pre-commit hook and the blocking `secret-scan` CI job (it scans the commits a change adds, on every PR) are a backstop, not the guard. If you leak one: **rotate first, delete second** — history is permanent.
- No customer/partner names, cloud identifiers (AWS account IDs, ARNs, bucket names: resolve at runtime), internal-tracker issue numbers, or teammate names in code, comments, commits, branch names, PR text, or review comments.
- **Security controls: describe the change, never the weakness.** A PR, commit or comment about a rate limit, WAF rule, challenge or alarm says what the code now does, not what it closes, what reached it or what is still open; that detail goes on the private tracker. Committed docs and code comments follow the same rule; operations runbooks, incident notes and rollout status lists belong in the private repo. Thank reviewers in the PR conversation, never by name in a commit message. Details in [CONTRIBUTING.md](./CONTRIBUTING.md#pr-description--follow-the-template).
- **ASCII only** in code and comments - no curly quotes, em-dashes, or other smart punctuation. Two guards enforce this in both the pre-commit hook and CI: `scripts/check-no-control-bytes.sh` rejects raw control bytes anywhere in a changed `.ts`/`.tsx` file, and `scripts/check-no-smart-punctuation.sh` rejects U+2013, U+2014, U+2018, U+2019, U+201C and U+201D in `.ts`/`.tsx`/`.mts`/`.cts` **on added lines only**. So pre-existing prose in a file you touch is not your problem, but every line you add must be ASCII. There is no exemption for user-facing strings: when a typographic character is genuinely wanted, write it as an escape (`'\u2014'`) so it stays visible in review and greppable. Docs (`.md`) are not gated by a script, but the same rule applies by convention.
- **CRITICAL — never describe premium overlay change details in this public repo.** The premium overlay repos are private, and their change details (features, integrations, fixes, internal codenames) may be sensitive. Commit messages, PR titles, PR bodies, and issues in this repo must never describe _what_ changed in an overlay, only that a mechanical, overlay-related change occurred. Put the real "why" (what changed and how it was verified) in the **private** overlay repo's own PR, not here.

## Commit identity

Commit under a **single, consistent email that is verified on your GitHub account**, and use the same one you sign the CLA with. Set it per-clone (no `--global`, so your other repos keep their own identity):

```bash
git config user.email "you@example.com"   # a verified email on your GitHub account
```

GitHub only links a commit to your account when the email is verified there, and using one verified email consistently is what keeps the CLA check matching you. Don't let your identity drift across commits.

## Key commands

| Task                                                   | Command (cached)              | Uncached fallback                                |
| ------------------------------------------------------ | ----------------------------- | ------------------------------------------------ |
| **Verify a branch (default)**                          | `pnpm verify`                 | see below                                        |
| Repo guards (CI's Repo Guards job, minus actionlint)   | `bash scripts/repo-guards.sh` | -                                                |
| Type check all (what CI gates: TypeScript 7 as `tsgo`) | `pnpm turbo:typecheck`        | `pnpm -w typecheck && pnpm -r typecheck`         |
| Type check all, pure tsc (nightly baseline)            | `pnpm turbo:typecheck:tsc`    | `pnpm -w typecheck:tsc && pnpm -r typecheck:tsc` |
| Test all                                               | `pnpm turbo:test`             | `pnpm -r test`                                   |
| Lint (CI parity)                                       | `pnpm lint:check`             | —                                                |
| Build core packages                                    | `pnpm turbo:core:build`       | `pnpm core:build`                                |
| Test one package                                       | `pnpm --filter <pkg> test`    | e.g. `pnpm --filter @bike4mind/agents test`      |

Verify before pushing: `pnpm verify`. It checks only what your branch changed against `origin/main` (`TURBO_SCM_BASE` overrides); whole-repo verification is PR CI's job, so many sessions verifying at once do not starve each other. It runs `scripts/repo-guards.sh` (CI's Repo Guards job except actionlint, checks in parallel; its python suites run locally only when `scripts/` or `.github/` changed), then `typecheck` for the changed packages plus their dependents, and `test` for the changed packages only (dependents' tests run in CI), each widened to any package whose turbo.json inputs read a changed file (e.g. `workers` for an `apps/client` change), then the infra typecheck when something infra compiles changed, then lints the changed files. Root config and lockfile changes widen the typecheck to the full graph. `--repo-scan` adds the whole-repo `test:repo` lane (after a cached `turbo:core:build`); `--full` runs everything over the whole repo, as CI does. Unset `VITEST_MAX_WORKERS` defaults to `25%` per pool. The pre-push hook runs the guards and the affected typecheck only, and skips both when a passing `pnpm verify` already checked the same working tree (a per-worktree stamp; commit after verifying and the push is near-instant). Extra flags go to turbo: `pnpm verify --concurrency=4` on a busy machine; `--no-lint`, `--no-guards`, `--tasks typecheck` narrow it.

## Project structure

- **`apps/client`** — Next.js app: a Tanstack-Router SPA plus the Pages-API backend (`pages/api/*`). Next.js is used only for the API routes; all client routing is Tanstack Router.
- **`apps/workers`** - background workers moving out of `apps/client`: the EventBridge handlers (`src/events`), the scheduled cron handlers and triage SQS workers (`src/cron`), the preview data syncer (`src/jobs`), the inbound email parser and analyzer (`src/emailIngestion`), the comms/ops, data-lake pipeline, What's New, image generation, generation job, quest export, lake ingest, agent executor and Slack quest processor queue handlers (`src/queueHandlers`), the S3 upload-complete handlers (`src/s3`), the database migrator, seeder and preview cleaner (`src/database`), the image processor (`src/media`), the publish-time React artifact transpiler (`src/publish`), the CLI tools Lambda (`src/cli`), the MCP call Lambda (`src/mcp`), the security alert processor and attack-simulation runner (`src/security`), the deep-agent wake handler (`src/deepAgent`), the self-host worker runner (`src/selfhost`), and the self-host agent executor (`src/agentExecutor`). Shared server code is moving into `packages/server-utils`; until a file has moved, workers import it from `apps/client/server/*` through an interim `@server/*` alias. The dependency is one-way: `apps/client` must never import `apps/workers` (lint-enforced).
- **`docs-site/`** - the public Docusaurus site for docs.bike4mind.com. Every merge to `main` that touches it auto-deploys to production, so everything in it is published. Read [`docs-site/CLAUDE.md`](./docs-site/CLAUDE.md) before editing.
- **`packages/cli`** — interactive CLI + ReAct agent.
- **`b4m-core/*`** — the engine, published as `@bike4mind/*` packages (`common`, `utils`, `agents`, `services`, `llm-adapters`, `db-core`, etc.). Core packages live at `b4m-core/<name>` and are symlinked into `node_modules/@bike4mind/<name>`.
- **`packages/server-utils`** - the `@bike4mind/server-utils` package: server code shared by `apps/client` and `apps/workers`. Source-only (no build), so each consumer runtime needs extra wiring; see its README.
- **`packages/database`** — the `@bike4mind/database` package: Mongoose models, queries, and shared DB utils.
- Realtime WebSocket fanout ships as a separate container image, referenced per deploy via the `SUBSCRIBER_FANOUT_IMAGE` env var (it lives in its own repo; see `infra/subscriberFanout.ts`).

## Turborepo build orchestration

Turbo gives cached, topologically-ordered builds; the `pnpm` commands still work as fallback.

- **Many worktrees on one machine:** turbo's local cache defaults to `.turbo/cache` inside each worktree, so a fresh worktree misses on everything. Task hashes are content-based, not path-based, so worktrees can share one store: `export TURBO_CACHE_DIR="$HOME/.cache/turbo-b4m"` in your shell profile (the pre-push hook defaults to it). Prune it occasionally, e.g. `find "${TURBO_CACHE_DIR:-$HOME/.cache/turbo-b4m}" -type f -mtime +14 -delete`.
- **Pre-push concurrency:** the pre-push hook caps turbo at `--concurrency=25%` of cores, since each typecheck task is itself multi-threaded. Override with `TURBO_CONCURRENCY` (this hook's own variable, not one turbo reads), e.g. `TURBO_CONCURRENCY=4 git push`.
- Repeat runs are near-instant on a cache hit. `turbo:core:build` builds packages in dependency order (common → utils → agents → services → …).
- **Do not run `turbo build` unfiltered** — it would try to `next build` the SPA outside its deploy context. Use `pnpm turbo:core:build` / `pnpm turbo:build`.
- If builds seem stale after a big change, add `--force`.
- **Worker-pool budget:** each package's vitest defaults to all host cores, so running many packages at once oversubscribes CPU. Set `VITEST_MAX_WORKERS` (e.g. `2` or `25%`) to cap each pool; the shared `vitest.shared.ts` wires it in. CI runs tests as a sharded matrix so an orchestrator running N packages should keep `N × VITEST_MAX_WORKERS ≤ cores`.
- **Database tests must use `createMongoServer()`** (`packages/database/src/__test__/createMongoServer.ts`) instead of `MongoMemoryServer.create()` — it retries on the port-collision race that occurs under parallel execution.

## TypeScript guidelines

- **Avoid `any`.** Use it only as a last resort and **document why** in a comment.
- Prefer `unknown` (forces narrowing), generics (`<T extends …>`), union types, or `Record<string, unknown>` over `any`.
- `no-explicit-any` is an error; legacy uses are baselined per file in `eslint-suppressions.json`. After removing one, run `pnpm lint --prune-suppressions`.
- ✅ `const data: unknown = await fetch(); if (typeof data === 'object') { … }`
- ⚠️ `const legacy: any = …; // any: third-party lib ships no types`

## Comment hygiene

Code describes _what_ it does and comments explain the _why_ that the code can't.

- **Clear code gets zero comments.** Add concise comments only for a real reason like a non-obvious constraint, a gotcha, unique context, a unit (e.g. ms).
- **Never restate the code.** No multi-line preamble on a simple statement; no long essay on a simple function. If the comment just re-says the code, delete it.
- **Complex code gets 1-2 lines** covering what isn't visible from the code itself: the reasoning, the tradeoff, the edge case. Go longer only when genuinely justified.
- **Function/block comments: as descriptive as needed, and no more.** State the contract (purpose, non-obvious inputs/outputs, side effects) concisely; skip the play-by-play.
- **Keep cross-references.** A comment that points to a related module, spells out an invariant across areas, or warns "must stay in sync with X" saves the reader a hunt. This is the one kind of comment to be generous with.
- **Don't cite tickets for routine changes.** Reference an external source only when it carries context that can't live in the code and a future reader will actually need. Reminder: this is a public repo, so internal tracker numbers are never allowed regardless.

## Testing guidelines

**File placement:**

- **Co-locate** tests next to the source (`Foo.tsx` + `Foo.test.tsx`).
- **Exception:** files under `pages/` use a `__tests__/` subdirectory (Next.js treats every file in `pages/` as a route).
- Pure utilities with no single owner may use a `__tests__/` subdirectory.

**Test environment in `apps/client`** — the package runs two vitest projects (`apps/client/vitest.config.mts`), because a DOM is expensive and most of this package doesn't need one:

| project | covers                                                           | environment |
| ------- | ---------------------------------------------------------------- | ----------- |
| `node`  | `server/**`, `pages/**` (route/queue/cron handlers, server libs) | `node`      |
| `jsdom` | everything else (`app/**` components and hooks)                  | `jsdom`     |

- A file that needs the other environment says so **per file**, as the first line: `// @vitest-environment jsdom` (or `node`). Prefer that over widening a project's globs.
- A `server/`/`pages/` test that touches `document`/`window`/`render` fails immediately with `ReferenceError: document is not defined` — that's the signal to add the docblock, not to change the config.
- Run one side only with `pnpm --filter @bike4mind/client exec vitest run --project node`.
- Watch out for mocks that were silently dead under jsdom and now bite: `vi.mock('crypto', …)` in particular takes effect under `node`, so an assertion that contradicted its own mock starts failing (correctly).

**The `apps/client` unit suite is sharded in CI** across three `test-shards` legs (`Run Tests (client 1/3)` …), each running `--shard=i/3`. vitest slices a hash-sorted list of file paths, so the legs tile the file set exactly and a new test file lands in exactly one of them — nothing to update when you add a test.

- Reproduce one leg locally: `pnpm --filter @bike4mind/client test --shard=2/3`.
- **Never add a pnpm `--` before test-command args in CI.** `pnpm … test -- --shard=2/3` forwards the literal `--` to vitest, which reads the rest as positional path filters: the shard is ignored, the leg silently runs the whole suite, and nothing errors. The legs run through turbo, whose own `--` is required and is not forwarded (`turbo run test … -- --shard=2/3` runs `pnpm run test --shard=2/3`). `packages/scripts/src/checkClientTestShards.test.ts` fails the build if that shape or a leg goes missing.
- **CI skips a package's tests when its turbo hash matches a cached pass** (`.turbo/cache`, restored per leg; saved only from push to `main`). A test that reads a file outside its package needs that file in its `<pkg>#test` inputs in `turbo.json`, or the package in `WHOLE_REPO_TEST_PACKAGES` in `scripts/turbo-test-cache.mjs` if it scans the repo; `scripts/__tests__/turbo-test-cache.test.mjs` fails the build when neither holds. A test that scans the whole repo can instead be named `*.repo.test.*`: the package's `test:repo` script runs it uncached on CI's `misc` leg, outside the `test` hash and outside `pnpm turbo:test`, so run it locally with `pnpm --filter @bike4mind/client test:repo`.
- Balance is by file **count**, not duration, so the legs are not equally long. The per-shard duration in each job's summary is how you spot one drifting.

**Element selection:** always use `data-testid` (naming `component-action-element`, e.g. `modal-confirm-btn`) — never CSS class names (MUI/Emotion generates random class names).

**MUI Joy component tests need the theme wrapper** (custom palette tokens like `background.surface2` break without it):

```tsx
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';

const appTheme = extendTheme({ ...getThemeConfig() });
const TestWrapper = ({ children }: { children: React.ReactNode }) => (
  <CssVarsProvider theme={appTheme}>{children}</CssVarsProvider>
);
```

**Mocking deep import chains:** if a component's transitive imports reach a context provider via a `@/`/`@client` alias, mock it explicitly, e.g. `vi.mock('@client/app/contexts/LLMContext', () => ({ useLLM: () => ({ /* … */ }) }))`.

## Database migrations

- Create core migrations with `pnpm migrate generate "<name>"`, which stamps the id from the current UTC time. **Never hand-pick or reuse an id**: CI rejects an added id that is not a fresh generated timestamp. Ordering below the current max is unnecessary, since every unapplied id runs.

## MongoDB index guidelines

- **Never use `index: true`** on a field definition — it's a query-optimization hint, not a data constraint, and scattering it across fields is the root cause of duplicate-index warnings.
- **`unique: true` on a field IS fine** — it describes the nature of the field (a data constraint).
- Declare all **performance indexes together** at the bottom of the schema via `schema.index()` (the only way to define compound indexes) so they're auditable at a glance.

```ts
const userSchema = new Schema({
  email: { type: String, required: true, unique: true }, // unique: data constraint ✅
  organizationId: { type: Schema.Types.ObjectId }, // no index: true ✅
});

userSchema.index({ organizationId: 1, createdAt: -1 }); // performance indexes together ✅
```

## Styling guidelines

- **MUI Joy** (`@mui/joy`) is the primary UI library; use `@mui/system` utilities (`styled`, `keyframes`) for advanced styling.
- **Do not install or use `@emotion`.**
- Styled components: `styled('div')(...)` with proper TypeScript types.
- **Size in rem, not px.** Font sizes come from Joy's type levels (`level="body-sm"`) or `fontSize` tokens (`'sm'`, `theme.vars.fontSize.sm`); padding, margins, gaps and fixed heights use Joy spacing units (`p: 2`) or rem. Keep px for borders, hairlines, outlines and shadows. The in-app Text size setting and the browser's own font-size setting both work through the root font size, so only rem follows them. Emotion styles (`sx`, `styled`, GlobalStyles) have their remaining px lengths converted to rem automatically (`apps/client/app/utils/pxToRem.ts`); inline `style`, CSS files, SVG attributes and px numbers passed as props are not, so write rem there. A measured or pointer length in `sx` (`getBoundingClientRect`, `clientX`) must be wrapped in `realPx()`, and a design size compared with a measurement in `scaledPx()`. The admin skin is the exception: [`DESIGN_GUIDE.md`](./apps/client/app/components/admin/DESIGN_GUIDE.md) specifies its own type and space scale.
- **Admin UI** (`apps/client/app/components/admin/**`) follows [`DESIGN_GUIDE.md`](./apps/client/app/components/admin/DESIGN_GUIDE.md): page anatomy, the action/save model, shared components and copy rules.

## Theme mode guidelines

- Compare theme mode via `const theme = useTheme(); const mode = theme.palette.mode;` — **not** `useColorScheme()`, which can return `'system'` and won't match `mode === 'dark'`. `theme.palette.mode` resolves `'system'` to the actual OS preference.
- Only use `useColorScheme()` when you need `setMode` to toggle.

## Routing guidelines

- **Always use Tanstack Router** (`@tanstack/react-router`) for client-side routing and its hooks (`useNavigate`, `useRouter`, `useLocation`, `useParams`).
- **Do not** use Next.js router hooks (`next/router`, `next/navigation`). Next.js serves only the Pages-API backend; the app is a SPA.

## Account selector (who pays)

- Users already choose who pays (the payer, or credit source): personal credits or any organization they belong to. In the web app it is the cards at the top of the profile menu (`AccountCard` in `ProfileMenu.tsx`). State: `useSelectedAccount` (`apps/client/app/components/Credits/selectedAccountStore.ts`); list and selection logic: `useAccounts` (`AccountSelector.tsx`). The desktop app's version is `AccountSwitcher.tsx`.
- The selection also decides which organization's models apply and which organization a new data lake is created in, not only the credits. Which lakes a user can read does not depend on the selection.
- **Never add a second account, payer or credit-source control.** If a feature bills the wrong account, make it follow this selection.
- A web request that spends credits must send the selected account (`switcherBillingTarget()` in `generationBillingTarget.ts` for generation routes). When none is sent, some routes fall back to the user's home organization.

## Public API endpoints

- A **public** endpoint (one an API key can call) is defined by a single **contract** — the source of truth the handler, validation, OpenAPI spec, and typed client all derive from. Do not hand-write inline request schemas + separate doc entries for a public route.
- Add/expose one by following [`b4m-core/common/src/api-contract/README.md`](./b4m-core/common/src/api-contract/README.md); copy the reference (`chat.contract.ts` + `apps/client/pages/api/chat.ts`).
- The contract must also satisfy [`CONVENTIONS.md`](./b4m-core/common/src/api-contract/CONVENTIONS.md) (shared error envelope, status table, scope + version rules). Most of it is gated by `assertContractConventions.ts` at spec-generation time, so a violation fails the build.
- Never call `.openapi()` in a shared schema/contract file (crashes the runtime handler); no `.catch()`/top-level `.transform()` in a public request schema (fail-quiet + not OpenAPI-representable).

## Server imports on API routes

A cold start loads the route's whole import graph, and each `@bike4mind/*` root barrel pulls in hundreds of modules. In API routes and the server code they reach, import from subpaths instead (`@bike4mind/database/models/<domain>/<Model>`, `@bike4mind/services/<service>/<fn>`; if one is missing, add a tsdown entry and an `exports` entry), and use `await import()` for SDKs that only some requests need. `apps/client/server/middlewares/baseApi.importGraph.repo.test.ts` enforces this for the routes in `HOT_ROUTES`.

## Infrastructure principles

Guardrails for new serverless resources in `infra/`:

1. Default Lambdas to **non-VPC**; add VPC only when reaching private resources.
2. One queue per (consumer, retry-policy) pair - merge duplicates with a discriminator field.
3. EventBridge for fan-out and cross-domain notifications; SQS for work queues.
4. Every async target gets a DLQ (Lambda async, SQS, EventBridge rules).
5. Cron is a smell for _triggering_; acceptable for _cleanup/reconciliation_.
6. Per-dev stages bill 24/7 - design for teardown.
7. Memory tuning beats consolidation for cost - use Lambda Power Tuning on hot paths.

Agent continuation queue depth limits (self-dispatch): a warning tier (`CHECKPOINT_DEPTH_WARNING`) and a hard stop (`MAX_CHECKPOINT_DEPTH`), both defined in `apps/workers/src/queueHandlers/agentExecutor.checkpointDepth.ts`.

## Dependency management

- **Avoid adding dependencies to the root `package.json`.** Install them in the specific workspace package that uses them — clearer ownership, better tree-shaking. Only truly cross-cutting deps belong at the root.

## Commit & PR conventions

- **Conventional Commits**: `type(scope): description` (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, …). PR titles are validated in CI and drive the automatic changeset + version bump — no manual `pnpm changeset` needed. Breaking changes use `!` (e.g. `feat(agents)!: …`).
- Branch naming: `type/short-description` (e.g. `fix/questmaster-spinner`) — no tracker issue numbers.
- Fill the PR template, get CI green, address the automated review, and let a **human click merge**. First PR: sign the CLA as described in [CONTRIBUTING.md](./CONTRIBUTING.md#contributor-license-agreement-cla).
