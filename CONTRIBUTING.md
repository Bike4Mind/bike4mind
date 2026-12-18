# Contributing to Bike4Mind

Thank you for your interest in contributing! Bike4Mind is an **open-core** project: the source in this repository is publicly available under the [Business Source License 1.1](./LICENSE) so you can read it, run it, self-host it, and improve it — while Bike4Mind, Inc. operates the hosted service at [app.bike4mind.com](https://app.bike4mind.com).

This document explains everything you need to know to get a change from idea to merged PR. Please read it before opening your first pull request — PRs that follow this guide get reviewed and merged much faster.

## Table of Contents

- [How the project is licensed (and why it matters to you)](#how-the-project-is-licensed-and-why-it-matters-to-you)
- [Contributor License Agreement (CLA)](#contributor-license-agreement-cla)
- [Code of Conduct](#code-of-conduct)
- [Ways to contribute](#ways-to-contribute)
- [Before you write code: issue-first](#before-you-write-code-issue-first)
- [The open/closed boundary](#the-openclosed-boundary)
- [Premium overlays and the tracked lockfile](#premium-overlays-and-the-tracked-lockfile)
- [Development setup](#development-setup)
- [Project structure](#project-structure)
- [Engineering standards](#engineering-standards)
- [Git workflow: fork → branch → PR](#git-workflow-fork--branch--pr)
- [Pull request requirements](#pull-request-requirements)
- [CI: the checks your PR must pass](#ci-the-checks-your-pr-must-pass)
- [The review process](#the-review-process)
- [Reporting security vulnerabilities](#reporting-security-vulnerabilities)
- [Reporting bugs](#reporting-bugs)
- [Questions and community](#questions-and-community)

## How the project is licensed (and why it matters to you)

The repository is licensed under the **Business Source License 1.1 (BUSL-1.1)** with a broad Additional Use Grant:

- ✅ You **may** read, modify, redistribute, and make production use of the code — including self-hosting it on your own infrastructure for your organization's internal use, and building/commercializing your own products on top of it.
- ❌ You **may not** offer the software to third parties as a competing hosted/managed service (a "Bike4Mind Service" as defined in the [LICENSE](./LICENSE)).
- 🕓 Each released version **automatically converts to Apache-2.0** two years after its public release.
- 🙏 If you fork or build on it, you're **encouraged** (not required, during the source-available window) to keep the [NOTICE](./NOTICE) and say your product is "built on Bike4Mind." You may use the name for that accurate, nominative purpose — just not as your own product name or in a way that implies endorsement. Once a version converts to Apache-2.0, keeping the NOTICE when you distribute that version becomes required (Apache §4(d)) — the obligation attaches to distribution, not to hosted use.

This license will never be tightened. For alternative licensing arrangements, contact **licensing@bike4mind.com**.

## Contributor License Agreement (CLA)

Because each version of the code converts to Apache-2.0 on its Change Date, Bike4Mind, Inc. must hold sufficient rights to every contribution to perform that relicense. For that reason, **all contributors must sign our CLA before their first PR can merge**.

- Signing is a one-time, automated step: the CLA bot will comment on your first PR with instructions, and signing is done by replying to the bot / clicking through — no paperwork.
- The CLA grants Bike4Mind, Inc. the right to distribute your contribution under the repository license (including the scheduled Apache-2.0 conversion). **You retain copyright** to your work.
- PRs cannot merge until the CLA check passes.

If you are contributing on behalf of your employer, make sure you are authorized to sign, or ask us about a corporate CLA.

## Code of Conduct

We follow the [Contributor Covenant](https://www.contributor-covenant.org/) — see [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md). In short: be respectful, be constructive, assume good faith, and keep discussions focused on the work. Report unacceptable behavior through the contact listed in the Code of Conduct.

## Ways to contribute

You don't have to write code to contribute meaningfully:

- **Bug reports** — a precise, reproducible bug report is one of the most valuable contributions there is. See [Reporting bugs](#reporting-bugs).
- **Documentation** — fixes and improvements to `docs-site/` (Docusaurus) and inline docs are always welcome and are a great first contribution.
- **Bug fixes** — look for issues labeled `good first issue` or `help wanted`.
- **Features** — welcome, but **discuss first** (see below). Unsolicited large feature PRs are the most likely category to be declined.
- **Tests** — improving coverage on under-tested areas is always appreciated.
- **Self-hosting feedback** — reports about rough edges in the self-host experience directly improve the project's most important on-ramp.

## Before you write code: issue-first

For anything larger than a trivial fix (typo, obvious one-line bug, doc correction):

1. **Search existing issues** to see if it's already tracked or being worked on.
2. **Open an issue first** describing the problem and your proposed approach.
3. **Wait for a maintainer to confirm direction** before investing significant effort.

This protects your time. The most painful outcome for everyone is a large, well-crafted PR that must be declined because it conflicts with in-flight work, crosses the open/closed boundary, or takes an approach the maintainers can't own long-term. A short issue discussion up front prevents that.

Maintainers triage issues with priority labels `P0` (critical) through `P3` (nice-to-have); these indicate how we stack-rank our own effort, not whether community PRs are welcome — a well-made PR for a `P3` issue is still a welcome PR.

## The open/closed boundary

Bike4Mind is open-core. The agent engine, LLM adapters, CLI, data models, and self-hosting paths are open and are the primary surface for community contribution. Operating the multi-tenant hosted service (billing, entitlements enforcement, hosted infrastructure and deployment) is Bike4Mind, Inc.'s business, and features in that area are driven by the core team.

Practical guidance:

- Contributions that improve the **engine, adapters, CLI, self-host experience, docs, tests, and developer experience** are the sweet spot.
- PRs that add **new third-party paid-service dependencies**, alter **billing/entitlement mechanics**, or change **hosted-deployment infrastructure** need explicit maintainer sign-off in an issue before you start.
- When in doubt, ask in an issue — "is this in scope for a community PR?" is always a fine question.

## Premium overlays and the tracked lockfile

**If you are contributing to the open core, this section does not affect you** — there are no overlays in a public checkout, so `pnpm install` leaves `pnpm-lock.yaml` untouched. It matters only if you work in a tree where a private overlay has been hydrated.

Closed-source features ship as *overlays*: separate private repositories mounted under `packages/premium/<name>/`. Nothing is committed there. Every mount point is listed individually in [`.gitignore`](./.gitignore) (deliberately — there is no blanket `packages/premium/*/` pattern, so an unlisted mount shows up as untracked instead of hiding), and the deploy pipeline clones each overlay at its pinned ref *before* running `pnpm install`.

### How overlays attach

`pnpm-workspace.yaml` globs `packages/premium/*` (plus a few nested build packages) as workspace members, **unconditionally, in every checkout**. The globs are inert when `packages/premium/` is empty, which is the state of every public clone and fork, so gating them behind a flag would buy nothing: pnpm resolves overlay `workspace:*` dependencies only when the globs are live, and making them conditional would mean preprocessing a static YAML file on every install.

Overlay code is wired into the app by codegen (`apps/client/scripts/generate-premium-glue.mjs`, run at postinstall), never by a hand-written import. Every generated file is gitignored. If an overlay is hydrated but not linked into `node_modules`, the codegen emits the *absent* form of each generated file rather than an import that cannot resolve — so a hydrated tree typechecks either way, with no manual symlinking.

### The lockfile rule

**`pnpm-lock.yaml` must always be generated with `packages/premium/` empty.**

Because the globs are live, an install with an overlay hydrated rewrites the lockfile to include the overlay's importer blocks — package names and dependency sets. Committing that would publish private structure into this public repository as ordinary-looking lockfile churn. Two guards enforce this:

- **Pre-commit** (`.husky/pre-commit`) rejects a staged lockfile containing `packages/premium/` paths.
- **CI** (`.github/workflows/lockfile-integrity.yml`) rejects it on every PR.

Both run [`scripts/check-no-overlay-lockfile.sh`](./scripts/check-no-overlay-lockfile.sh).

The rewrite is expected locally and is not a problem until you try to commit it. To clear it:

```bash
pnpm lockfile:restore
```

That restores the tracked lockfile from `HEAD` when — and only when — the change adds overlay paths; a real dependency change is left alone. Restoring is safe: `node_modules` is already linked and nothing rereads the lockfile until the next install.

To change a dependency for real from an overlay-hydrated tree, empty `packages/premium/` first, re-run `pnpm install`, and commit the resulting lockfile.

## Development setup

### Prerequisites

- **Git**
- **Node.js 24.x** (see `.nvmrc` — use `nvm use`)
- **pnpm 10+** (`npm install -g pnpm`)
- **Docker** (for running MongoDB locally via `compose.yaml`)
- **Gitleaks** (`brew install gitleaks` / your package manager) — used by the pre-commit hook

### Install, build, verify

```bash
# 1. Fork the repo on GitHub, then:
git clone git@github.com:<your-username>/<repo>.git
cd <repo>
git remote add upstream git@github.com:<upstream-org>/<repo>.git

# 2. Install dependencies (all workspaces)
pnpm i -r

# 3. Install the git hooks (gitleaks secret scan + lint-staged)
./install-hooks.sh

# 4. Build the core packages (dependency-ordered, cached)
pnpm turbo:core:build

# 5. Verify your environment works before changing anything
pnpm turbo:typecheck   # TypeScript across all packages
pnpm turbo:test        # all test suites (MongoDB tests use mongodb-memory-server — no local DB needed)
pnpm lint:check        # ESLint, error severity only (mirrors the CI gate)
```

If all three pass on a clean checkout, you're ready. **Most contributions can be fully developed and validated with just typecheck + tests + lint** — you do not need AWS access or a running full stack to fix a bug in the engine, adapters, or data models.

To run the application locally (needed for UI work), see the [self-hosting documentation](https://docs.bike4mind.com/self-host). `compose.yaml` provides a local MongoDB replica set (`docker compose up db`).

The MongoDB version tests run against is pinned in the root `package.json` (`config.mongodbMemoryServer.version`); the CI binary cache follows it and `compose.yaml` tags the same major.minor. Change them together, on purpose (`packages/scripts/src/mongodbVersionPin.test.ts` enforces it). `MONGOMS_VERSION=<x.y.z>` overrides the pin for a one-off local run. If your local `./data/db` was created by the untagged `mongo` image at 8.1 or newer, `mongo:8.0` will not start on it: remove `./data/db` (or dump and restore) before `docker compose up db`.

### Useful commands

| Task | Command | Notes |
|---|---|---|
| Verify a branch | `pnpm verify` | Typecheck, tests and lint for what your branch changed only, plus CI's repo guards (all but actionlint) and repo-scan tests |
| Typecheck | `pnpm turbo:typecheck` | TypeScript 7 as `tsgo`, as CI gates; `pnpm turbo:typecheck:tsc` is pure tsc 6.0 (nightly) |
| Run all tests | `pnpm turbo:test` | Parallel across packages |
| Test one package | `pnpm --filter <package> test` | e.g. `pnpm --filter @bike4mind/agents test` |
| Lint | `pnpm lint:check` | Mirrors CI |
| Build core packages | `pnpm turbo:core:build` | Add `--force` if builds seem stale |
| Docs preview | `cd docs-site && pnpm start` | http://localhost:3010 |

⚠️ Do **not** run unfiltered `turbo build` — it attempts to build the SST-managed apps outside their deploy context and will fail.

If you see unexpected type errors after pulling from `main`, rebuild: `pnpm i -r && pnpm turbo:core:build`.

## Project structure

```
├── apps/
│   ├── client/              # Next.js app — SPA (Tanstack Router) + API routes (Next.js pages API)
│   │   └── server/          # Backend service code behind the API routes
│   └── workers/             # Background workers (EventBridge, cron, queue handlers)
├── b4m-core/@bike4mind/*    # The core engine — published npm packages
│   ├── agents/ services/ utils/ common/   # Agent framework
│   ├── llm-adapters/        # Anthropic, OpenAI, Gemini, X.ai, Ollama adapters
│   └── mcp/ slack/ voice/ ...              # Capabilities
├── packages/
│   ├── cli/                 # Interactive CLI + ReAct agent (@bike4mind/cli)
│   ├── database/            # Mongoose models & migrations
│   └── typescript-config/   # Shared tsconfig
├── docs-site/               # Docusaurus documentation site
└── infra/                   # SST/AWS infrastructure for the hosted service
```

Realtime WebSocket fanout ships as a separate `@bike4mind/subscriber-fanout` image.

Build order for core packages: `common → utils → agents → services → slack` (handled automatically by `pnpm turbo:core:build`).

## Engineering standards

These are enforced in review; the full rationale for each lives in [CLAUDE.md](./CLAUDE.md) (our in-repo engineering standards document — it's written for AI coding agents, but the rules apply to everyone).

**TypeScript**
- Avoid `any`. Prefer `unknown` + narrowing, generics, or union types. If `any` is truly unavoidable, add a comment justifying it.

**Frontend**
- **MUI Joy** (`@mui/joy`) is the UI library. Do not add or use `@emotion` directly.
- **Tanstack Router** for all client-side routing. Never use Next.js router hooks — Next.js exists only for the pages API backend.
- For theme mode checks use `useTheme().palette.mode`, not `useColorScheme()` (which can return `'system'`).

**Database (Mongoose)**
- Never use `index: true` on field definitions. Declare all performance indexes together via `schema.index()` at the bottom of the schema file. `unique: true` on a field is fine (it's a data constraint).

**Testing**
- Co-locate tests next to source files (`Foo.tsx` → `Foo.test.tsx`). Exception: files under `pages/` use a `__tests__/` subdirectory.
- Select elements with `data-testid` (`component-action-element` naming), never CSS class names.
- MUI Joy component tests need the theme wrapper (see CLAUDE.md → Testing Guidelines for the snippet).
- New database tests must use `createMongoServer()` from `packages/database/src/__test__/createMongoServer.ts` instead of `MongoMemoryServer.create()` (avoids parallel-run port races).
- **New behavior needs tests.** Bug-fix PRs should include a test that fails without the fix.

**Documentation**
- User-facing features and API changes should update `docs-site/docs/` (Docusaurus markdown with frontmatter). Beware MDX escaping — a bare `<` followed by text breaks the build.
- Building an external app on Bike4Mind (sign-in, per-user billing)? See [Building an app on Bike4Mind](docs-site/docs/developers/building-on-b4m.md).

## Git workflow: fork → branch → PR

External contributions come in via the standard GitHub fork model. Direct pushes to this repository are restricted to maintainers, and **nobody** — maintainers included — pushes directly to `main`; every change lands through a reviewed PR.

1. **Fork** the repository to your own account.
2. **Keep your fork's `main` in sync** with upstream (`git fetch upstream && git rebase upstream/main` on your local main, or use GitHub's "Sync fork").
3. **Create a topic branch off `main`** in your fork. Branch naming: `type/short-description` — e.g. `fix/questmaster-spinner`, `feat/ollama-streaming`, `docs/self-host-guide`.
4. **Make focused commits** in [Conventional Commits](https://www.conventionalcommits.org/) format: `type(scope): description` — e.g. `fix(llm-adapters): handle empty stream chunks from Ollama`. Individual commit messages are squashed away on merge, but clean commits make review easier.
5. **One concern per PR.** A PR that fixes a bug *and* refactors an unrelated module *and* reformats files will be asked to split. Small, focused PRs merge fast; sprawling ones stall.
6. **Never commit secrets.** The gitleaks pre-commit hook and CI scans enforce this, but treat them as a backstop, not the guard.
7. **Push to your fork** and open a PR against `main`.

We **squash-merge** all PRs: your PR becomes exactly one commit on `main`, and **the PR title becomes the commit message** — which is why the PR title format is a blocking CI check (see below).

## Pull request requirements

### PR title — Conventional Commits (enforced by CI)

Your PR title must be a valid conventional commit header. Allowed types:

```
feat | fix | docs | style | refactor | perf | test | build | ci | chore
```

Examples: `feat(cli): add --offline flag`, `fix(database): dedupe quest index`, `docs: clarify self-host env vars`. A scope is encouraged but optional. Breaking changes use the `!` suffix: `feat(agents)!: change tool registration API`.

The title matters beyond cosmetics: **changesets (package version bumps) are auto-generated from the PR title.** `feat` → minor bump, `fix`/`perf`/`refactor` → patch, `!` → major, `chore`/`docs`/`test`/`ci`/`build`/`style` → no release. You do not need to run `pnpm changeset` manually unless you need to override the default (e.g. different bump types per package).

### PR description — follow the template

The [PR template](./.github/pull_request_template.md) is not decoration; fill in every applicable section:

- **Description** — what problem this solves and why this approach. Link the issue it addresses (`Closes #123`).
- **Changes** — a bulleted list of what changed, for reviewers.
- **Guide for Testers** — numbered, step-by-step manual verification instructions that someone *without codebase knowledge* can follow. One action per step, exact navigation paths and input values, expected result after each step. For API-only changes, provide re-runnable `curl` commands with expected responses. Do **not** write "run the tests" here — automated tests belong in CI, this section is for hands-on verification.
- **Screenshots/video** — required for any UI change.
- **Checklist** — actually do the items, don't just tick them.

When the PR adds or changes a security control (a rate limit, WAF rule, bot challenge, alarm, header check), the description, the commit messages and the review comments describe what the code now does. Everything else about the weakness lives on the private tracker, which the PR may reference by bare number only. Leave out:

- Exposure or impact statements: what an attacker could reach, for how long, how many accounts or how much money.
- Reproduction inputs: payloads, bypass spellings, header names or exact thresholds paired with the route they protect, commands against production.
- Names of surfaces that are still unprotected, including "X still holds" or "Y is left for a follow-up" notes.
- Quoted text or titles from private issues, and teammate names in commit messages or trailers. Thank reviewers in the PR conversation instead.

The same list applies to every file you commit, including design docs, READMEs and code comments. Document how a control works and how to configure it: setting names and where they live are fine, per-route values are not. Operations runbooks, incident notes and rollout status lists for a control belong in the private repo, not here.

### Scope hygiene

- No drive-by reformatting or mass renames mixed into functional changes.
- Match the style of surrounding code (comment density, naming, idiom).
- Keep dependencies scoped: add new dependencies to the specific workspace package that uses them, not the root `package.json`. New runtime dependencies need justification in the PR description.

## CI: the checks your PR must pass

All of these are required and blocking:

| Check | What it verifies | Run it locally |
|---|---|---|
| **Semantic PR Title** | PR title is a valid conventional commit | — (fix the title) |
| **Typecheck** | TypeScript across all packages | `pnpm turbo:typecheck` |
| **Lint** | ESLint error-severity violations | `pnpm lint:check` |
| **Run Tests** | Full test suite (sharded in CI) | `pnpm turbo:test` |
| **Secret scan** | No credentials in the diff | gitleaks pre-commit hook |
| **Lockfile Integrity** | No integrity-less tarballs, and no [overlay paths](#premium-overlays-and-the-tracked-lockfile), in `pnpm-lock.yaml` | `bash scripts/check-no-overlay-lockfile.sh` |
| **CLA** | You've signed the CLA | one-time, via bot |

Run typecheck, lint, and tests locally before pushing - it's dramatically faster than round-tripping through CI. `pnpm verify` does all three for just what your branch changed, and also runs CI's repo guards except actionlint (`bash scripts/repo-guards.sh`) and the whole-repo `test:repo` lane. The pre-push hook runs the guards and the affected typecheck, and skips both when a passing `pnpm verify` already checked the same files.

Two notes specific to fork PRs:

- CI for first-time contributors requires a maintainer to approve the workflow run — this is standard GitHub security, not a judgment on your PR. It happens quickly after triage.
- Some internal automation (e.g. the AI review bot) doesn't run on fork PRs because it requires repository secrets. Maintainers will run those stages after initial review where relevant. Preview environments are unaffected by fork status — see below — since a maintainer triggers them out-of-band from an internal pipeline.

### Restricted terms

The **Restricted Terms** check blocks a maintainer-configured list of restricted terms from PR text and diffs: the PR title, body and branch name, every commit message, and the lines your PR adds. Maintainers keep the list in a repository secret, so it is not published. When the check fails, its log names only where the hit is (for example a commit or a file and line), never the matched text. Edit or reword that spot (rewrite the commit message if the hit is there) and push again. If you cannot tell what matched, ask a maintainer on the PR.

Two details the location tells you:

- A hit named `commit <sha> ...` is in that commit's own diff, which stays in the branch history even if a later commit removes the line. Squash or rewrite that commit; editing the file in a new commit does not clear it.
- A file GitHub cannot show a diff for (binary, or too large) is checked in full at the commit being checked (for binary files, its readable text), not line by line.

The check does not read issue comments, reviews or review replies, so give those the same care by hand. A force-push does not remove a pushed commit from GitHub: it stays reachable by SHA, so a push that should not have happened needs a maintainer to file a support request, not a history rewrite.

### Fixing a dependency advisory

The **Dependency Audit Gate** check runs `pnpm audit` on your PR and on the commit it targets, and fails only on high/critical advisories that your PR's dependency changes introduce. Advisories already on `main` show as warnings and in the job summary; a scheduled audit of `main` tracks those in a single `Dependency audit: high/critical advisories on main` issue. The gate is not a required check, but please don't merge with it red.

To fix a failing gate (or the tracking issue):

1. Raise the floor in `overrides` in the root `pnpm-workspace.yaml` to the patched version, keyed `name@>=M.0.0 <X` (or `>=0.M.0 <X` below 1.0.0), where `X` is the patched version and the lower bound is the start of its semver line (e.g. `"markdown-it@>=14.0.0 <14.3.3": "^14.3.3"`). An unscoped `name@<X` key also catches older majors the advisory does not cover, and `scripts/check-pnpm-overrides.mjs` does not check selector keys, so a dependent on an older major would be moved across silently. Raise an existing unscoped key in place rather than narrowing it.
2. Update the lockfile with `pnpm install --lockfile-only`, then confirm it is consistent with `pnpm install --frozen-lockfile --lockfile-only`. Run `node scripts/check-pnpm-overrides.mjs` after an install that changed overrides (the Lockfile Integrity check runs it too).
3. Run the gate locally: `pnpm audit --json > r.json; PACKAGES_JSON_REPORT_PATH=r.json node scripts/audit-gate.mjs`.
4. Only if no patched version exists, or the vulnerable code path is not reachable, add the GHSA id to `scripts/audit-allowlist.json` instead, and explain why in the PR.

When the scheduled audit finds advisories on `main`, it also opens an auto-fix PR from the `ci/dependency-audit-autofix` branch that applies steps 1 and 2. A human reviews its lockfile diff and merges it; prefer that PR over writing the same bump by hand.

The auto-fix only raises a floor within the installed major. Anything else (a major bump, no patched release, a range or line override) is listed in the tracking issue between `<!-- dependency-audit-skipped -->` markers, one `GHSA | package | severity | reason` line each (the reason is everything after the third ` | `). An empty block means nothing was skipped; a missing block means the run could not tell.

### Preview deploys

Preview environments (`pr<N>.preview.bike4mind.com`) are created **on demand by maintainers** through an internal deploy pipeline — there is no label or comment command on this repo that triggers one. Every PR still runs the full CI suite (typecheck, lint, tests). When a maintainer wants to exercise your change in a live environment, they trigger a preview and a bot comment with the URL appears on the PR; previews are torn down automatically when the PR closes or after 3 days without a redeploy. The required **Deploy** check stays green either way — the absence of a preview is expected, not a failure.

**Embeddings on a preview run on Bedrock, not OpenAI.** Preview stages deliberately carry no OpenAI key - one shared key across every open PR's preview would burn embedding spend continuously - so the paths that embed the file corpus (data-lake ingestion, knowledge search, spidering) fall back to the keyless Bedrock embedder, which authenticates with the stage's own AWS role. That fallback is resolved at the embedding seam by `resolveEmbeddingWithKeylessFallback`, once the stage's real credentials are known; you don't have to configure anything.

Mementos are the exception: the memory ledger is pinned to `MEMENTO_EMBEDDING_MODEL` independently of the `defaultEmbeddingModel` setting, and on a keyless stage it records facts without a vector rather than switching provider.

If you specifically need to exercise the OpenAI embedding path on a preview, an admin can paste a key into Admin Settings, or you can save your own personal key in user settings. Both are read from the database rather than baked into the deploy, so no redeploy is needed - but the admin-settings path is served through a per-process cache with a 5-minute TTL, so give it up to that long (or wait for a cold start) before concluding it didn't take. The keyless fallback is keyed to the **requested model's own provider**, not to cloud credentials in general: a stage holding only a VoyageAI key still falls back to Bedrock while **Default Embedding Model** names an OpenAI model, because the model that was asked for is still unreachable. So supply the credential for whichever provider that setting names, and ingestion goes back to it. Adding the key as a deploy secret does *not* work: an SST secret arrives as a linked Resource, never as the `process.env` value the embedding path would read.

## The review process

1. **Automated checks run first.** Get them green — maintainers generally review PRs with passing checks before ones without.
2. **A maintainer reviews** for correctness, design fit, boundary fit, test coverage, and maintainability. Review is prioritized by issue priority (P0 → P3) and PR readiness; small, focused, well-tested PRs are the fastest path through the queue. Review capacity for community PRs is best-effort — a supportive ping after a period of silence is welcome; opening duplicate PRs is not.
3. **Respond to feedback with new commits** (don't force-push over the review history; we squash at merge anyway). Mark conversations resolved as you address them — all conversations must be resolved before merge.
4. **Stale PRs**: PRs with unaddressed feedback and no activity get labeled stale and eventually closed by automation. Closing isn't rejection — you can reopen when you have bandwidth.
5. **A maintainer merges** (squash) once approved and green. Your change ships to the hosted platform through our normal release pipeline, and to self-hosters in the next tagged release.

What gets PRs declined most often, in order: (1) no prior issue/discussion for a large change, (2) crossing the open/closed boundary, (3) missing tests, (4) scope sprawl, (5) new heavyweight dependencies without justification.

### Automated review comments and one-click autofixes

Bot reviewers (Copilot review comments, Copilot Autofix, CodeQL suggestions) are useful and worth reading. They are good at **noticing** — an unhandled boundary, a condition that looks wrong, a signature that changed. They are much weaker at **prescribing**, because they reason locally and often cannot see that the concern is already handled elsewhere in the file.

So treat a bot's finding as a question to investigate, and its patch as a hypothesis. Both still need a human to decide.

The commit-shaped suggestions deserve the most care and tend to get the least. A review comment costs you a reply; an applied autofix commit lands in your branch and can turn a green PR red, or worse, change behavior no test covers. Give an autofix commit the same scrutiny you would give a PR from someone who has not read the file.

Before accepting any suggested fix:

- **Run the tests it touches.** An autofix that breaks existing tests is telling you it changed behavior somebody deliberately pinned. Read those tests before you "fix" them.
- **Ask what the code already does about this.** If a guard, fallback, or validation already covers the concern somewhere else, the suggestion is duplicating it — and duplicating a guard in the wrong place usually fires earlier than the real one, replacing a specific, actionable error with a generic one.
- **Check for a failing case.** A fix with no test that fails without it is a guess. If the suggestion is right, it should be straightforward to write that test; if you cannot, be suspicious.
- **Watch for semantic changes to a predicate.** Formatting, typing, and null-safety suggestions are usually safe. A change to what a condition *means* — an inverted check, a widened comparison, a `>=` that becomes a `>` — is where these go wrong. Slow down there.
- **Read the comments around the line.** More than once, a suggestion has undone a deliberate decision explained in a comment directly above it.

Declining a bot suggestion is a normal outcome, not a lapse. Reply on the thread with the reasoning and move on — and when the finding is real but the proposed remedy is wrong, say both. If the reasoning is subtle, leave it in a comment at the call site so the same suggestion is not proposed and accepted next quarter.

## Reporting security vulnerabilities

**Do not open a public issue for a security vulnerability.**

Use GitHub's **private vulnerability reporting** on this repository ("Security" tab → "Report a vulnerability"), or see [SECURITY.md](./SECURITY.md) for the disclosure policy and contact details. We take security reports seriously and will coordinate a fix and disclosure with you.

## Reporting bugs

Use the bug report issue template and include:

- **Environment**: self-hosted (versions, deployment method) or hosted (app.bike4mind.com)
- **Steps to reproduce**: numbered, minimal, deterministic
- **Expected vs. actual behavior**
- **Logs/screenshots** with any secrets redacted

Precise reproductions get fixed dramatically faster than "it doesn't work" reports.

## Questions and community

- **Bug?** → GitHub issue (template).
- **Feature idea or design question?** → GitHub issue, before writing code.
- **Usage/self-hosting question?** → GitHub Discussions.
- **Security issue?** → Private vulnerability reporting (never a public issue).
- **Licensing question?** → licensing@bike4mind.com.

Thanks for contributing — we're glad you're here. 🚴‍♂️🧠
