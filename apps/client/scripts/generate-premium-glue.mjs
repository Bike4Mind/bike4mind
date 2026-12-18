#!/usr/bin/env node
/**
 * Premium overlay codegen.
 *
 * Discovers packages under packages/premium/ by reading their package.json
 * b4mContributions field, then generates glue files into apps/client:
 *
 *   app/premium-generated/premiumRoutes.generated.ts   - Tanstack SPA routes
 *   app/premium-generated/premiumNavItems.generated.ts  - nav/HUD slots
 *   app/premium-generated/premiumRouteIndexing.generated.ts - robots/sitemap policy
 *   app/premium-generated/premiumNotebookSidenavs.generated.ts - notebook sidenav slots
 *   app/premium-generated/premiumReplyAccessories.generated.ts - chat reply accessory slot
 *   pages/api/<stub>.ts (per-package)                  - Next.js API stubs
 *   server/premium-generated/<stub>.ts (per-package)   - SST Lambda handler stubs
 *   server/premium-generated/premiumPartnerSignupHooks.generated.ts - post-signup partner-rule hooks
 *   app/premium-generated/premiumLocalStorageKeys.generated.ts - owned LS key prefixes
 *   app/premium-generated/premiumWorkspaceCopyEntitlements.generated.ts - workspace copy grants
 *   app/premium-generated/premiumWorkspaceGrantDisplays.generated.ts - how a grant shows its workspace
 *   app/premium-generated/premiumToolDisplayLabels.generated.ts - overlay tool display names
 *   app/premium-generated/premiumToolRunningCopy.generated.ts - overlay tool loading copy
 *   server/premium-generated/premiumContracts.generated.ts - API contract contributions
 *   server/premium-generated/premiumApiRouteLoaders.generated.ts - lazy loaders for the API stubs
 *   server/premium-generated/deploymentOpenApi.generated.ts - deployment spec patch (null form)
 *
 * plus packages/scripts/migrate/migrations/core.generated.ts, the core migrations registry built
 * from the migration files on disk (not overlay glue, but every consumer already runs this script),
 *
 * and, because apps/workers reaches them too, into packages/server-utils/src/premium-generated/:
 *
 *   premiumLlmTools.generated.ts - LLM tool contributions
 *   premiumSystemPrompts.generated.ts - system prompt contributions
 *   premiumNavigableViews.generated.ts - navigation view registry contributions
 *   premiumAgentExtensions.generated.ts - agent surface profiles + tool-map guards
 *   premiumToolSideEffects.generated.ts - tool side-effect classifications
 *   premiumAdminSettings.generated.ts - contributed admin setting definitions
 *   premiumTutorialOwners.generated.ts - tutorial owner contributions
 *   premiumSlackInteractiveActions.generated.ts - Slack interactive action handlers
 *   premiumWorkspaceSessionSettings.generated.ts - session fields owned per workspace
 *   premiumWorkspaceDeniedTools.generated.ts - tools denied per workspace
 *   premiumHighRiskTools.generated.ts - tools the Skill Market scan holds for review
 *   premiumIntegrationAuditNames.generated.ts - integration names the audit log accepts on write
 *   premiumWorkspaceSurfaces.generated.ts - the registered workspace table
 *   premiumEntitlementGrants.generated.ts - entitlement registry rows
 *   premiumApiKeyScopes.generated.ts - contributed API-key scopes
 *   premiumMcpTools.generated.ts - MCP tools advertised by GET /api/mcp/tools
 *   premiumDataSubjectRegistry.generated.ts - overlay data-subject classifications and model names
 *
 * Two distinct "empty" forms when no premium packages are present:
 *   SPA/nav   -> emit the file with an empty exported array
 *   API/handler stubs -> emit ZERO files (no file = no import of absent package)
 *
 * A package that is hydrated but NOT resolvable from apps/client (no node_modules
 * link) gets the ABSENT form for all bare-specifier glue, with a warning. Emitting
 * real imports for an unlinked package fails typecheck/build repo-wide, which is
 * worse than the overlay's features being un-wired until it is linked.
 *
 * Relative-import glue (infra, migrations, contracts and the overlay-importing server-utils glue) is exempt: it imports overlay source by
 * relative path and needs no link. Note: infra glue itself is link-independent, but
 * the handler stubs it references (from generateServerHandlerStubs) are bare-specifier
 * and therefore omitted in the unlinked case. This is caught at deploy/bundle time
 * rather than silently, and CI builds are always linked.
 *
 * Run by: pnpm codegen (or automatically via predev/prebuild scripts)
 * The turbo codegen task is cache:false - output depends on node_modules link state,
 * which no turbo input glob can capture. codegen itself always re-runs; dependents
 * are unaffected because both link states typecheck clean.
 */

import {
  readdirSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  rmSync,
  renameSync,
  realpathSync,
} from 'node:fs';
import { resolve, dirname, join, sep, basename, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = resolve(__dirname, '..');
const REPO_ROOT = resolve(CLIENT_ROOT, '../..');
const PREMIUM_DIR = join(REPO_ROOT, 'packages/premium');
const GENERATED_DIR = join(CLIENT_ROOT, 'app/premium-generated');
const INFRA_GENERATED_DIR = join(REPO_ROOT, 'infra/premium-generated');
// Glue that apps/workers reaches as well as apps/client. No overlay is linked into this package, so
// the generators that import an overlay emit relative imports (see relativeOverlayImport()).
const SERVER_UTILS_GENERATED_DIR = join(REPO_ROOT, 'packages/server-utils/src/premium-generated');

// --- Discover premium packages ---

// True when node_modules/<pkgName> (at either root) resolves to packages/premium/<dir>.
function pointsAtLink(pkgName, dir) {
  const target = realpathSync(join(PREMIUM_DIR, dir));
  return [CLIENT_ROOT, REPO_ROOT].some(root => {
    try {
      return realpathSync(join(root, 'node_modules', ...pkgName.split('/'))) === target;
    } catch {
      return false; // not linked at this root
    }
  });
}

// Overlay discovery here must stay in sync with scripts/link-premium-overlays.mjs, which
// declares the packages this finds as apps/client dependencies so pnpm links them. Returns
// packages without b4mContributions too (contributions undefined); only the model check reads those.
// The dedupe rule must also stay in sync with discoverPremiumPackages() in ./premium-packages.mjs.
function discoverOverlayPackages() {
  if (!existsSync(PREMIUM_DIR)) return [];

  const packages = [];
  const byName = new Map();
  // Sorted so the fallback is deterministic when a package name repeats (e.g. a sibling
  // git worktree of an overlay); importing it twice registers duplicate routes.
  const entries = readdirSync(PREMIUM_DIR, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const pkgPath = join(PREMIUM_DIR, entry.name, 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (typeof pkg.name !== 'string') continue;
      const candidate = { name: pkg.name, dir: entry.name, contributions: pkg.b4mContributions };
      const index = byName.get(pkg.name);
      if (index === undefined) {
        byName.set(pkg.name, packages.length);
        packages.push(candidate);
        continue;
      }
      // Several generators key off pkg.dir, so the survivor must be the directory pnpm
      // actually links; sorted-first only when the link does not point at the newcomer.
      const kept = packages[index];
      const [winner, loser] = pointsAtLink(pkg.name, entry.name) ? [candidate, kept] : [kept, candidate];
      packages[index] = winner;
      console.warn(`[codegen] skipping ${loser.dir}: package "${pkg.name}" already discovered, keeping ${winner.dir}`);
    } catch {
      // malformed package.json - skip
    }
  }
  return packages;
}

// Node resolves a bare specifier from apps/client by walking node_modules up the
// tree, so the package must be linked at one of these roots. Being hydrated under
// packages/premium/ is not enough: pnpm only links workspace packages somewhere a
// package.json declares them.
function isLinkedIntoClient(pkgName) {
  const segments = pkgName.split('/');
  // Check for package.json, not just the dir: an empty/broken dir would satisfy
  // existsSync while still failing real module resolution.
  return [CLIENT_ROOT, REPO_ROOT].some(root => existsSync(join(root, 'node_modules', ...segments, 'package.json')));
}

// --- Generate helpers ---

const GENERATED_BANNER = `// AUTO-GENERATED by scripts/generate-premium-glue.mjs — do not edit.
// Re-run: pnpm codegen
// This file is gitignored. It is regenerated on every build and dev server start.
`;

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

function writeFile(path, content) {
  ensureDir(dirname(path));
  // Rewriting identical files on every start fires watcher events, and sst dev
  // crashes when it lstats the temp file after the rename has removed it.
  if (existsSync(path) && readFileSync(path, 'utf8') === content) {
    console.log(`  unchanged ${path.replace(REPO_ROOT + '/', '')}`);
    return;
  }
  // Atomic write: write to a temp file in the same directory, then rename over the
  // real path. A plain writeFileSync truncates the target before writing its new
  // content, so a concurrent reader (e.g. another turbo task's test statically
  // importing this exact generated file, in a different package with no ordering
  // edge against THIS one - see @bike4mind/scripts's migrations/index.test.ts) can
  // observe an empty or partial file mid-write. rename() is atomic as long as the
  // temp file and the target share a directory (same filesystem), which this
  // guarantees; the PID+random suffix avoids collisions between concurrent codegen
  // runs writing the same file.
  const tmpPath = join(dirname(path), `.${basename(path)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, path);
  console.log(`  wrote ${path.replace(REPO_ROOT + '/', '')}`);
}

// A bare ES module specifier: package name, optional scope, optional subpath.
// These values are interpolated raw into generated `import ... from '<spec>'`,
// so reject anything with quotes/semicolons/whitespace that could break out of
// the string literal and inject code. First-party today, but the seam is
// designed for third-party-ish packages to self-describe (b4mContributions).
// NOTE: the char class includes `.`, so the regex alone still matches `..` and
// `.` path segments (e.g. "../../x", "foo/../bar") - a relative import, which is
// exactly what a *bare* specifier must not be. Reject those segments explicitly.
const MODULE_SPECIFIER_RE = /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+(\/[a-z0-9._-]+)*$/i;

function assertModuleSpecifier(value, pkgName, field) {
  if (typeof value !== 'string' || !MODULE_SPECIFIER_RE.test(value)) {
    throw new Error(
      `[codegen] invalid ${field} from package "${pkgName}": ` +
        `${JSON.stringify(value)} is not a bare module specifier`
    );
  }
  if (value.split('/').some(seg => seg === '..' || seg === '.')) {
    throw new Error(
      `[codegen] invalid ${field} from package "${pkgName}": ` +
        `${JSON.stringify(value)} contains a relative-path segment (. or ..)`
    );
  }
}

// A localStorage key prefix contributed as literal data (b4mContributions.
// localStorageKeyPrefixes). Interpolated raw into a generated string literal, so the
// charset is deliberately narrow - the punctuation real keys use as separators, and
// nothing that could terminate the literal or inject code.
const LS_KEY_PREFIX_RE = /^[a-z0-9][a-z0-9:_.-]*$/i;

function assertLocalStorageKeyPrefix(value, pkgName) {
  // An empty prefix matches every key, turning the sweep into localStorage.clear()
  // and taking core's own keys with it. Reject loudly rather than at 3am.
  if (typeof value !== 'string' || !LS_KEY_PREFIX_RE.test(value)) {
    throw new Error(
      `[codegen] invalid localStorageKeyPrefixes entry from package "${pkgName}": ` +
        `${JSON.stringify(value)} is not a non-empty key prefix of [A-Za-z0-9:_.-]`
    );
  }
}

// --- Generate SPA routes ---

function generateSpaRoutes(packages) {
  const outPath = join(GENERATED_DIR, 'premiumRoutes.generated.ts');
  // Core-owned descriptor type. Annotating BOTH forms with it (rather than
  // letting the empty form fall back to `unknown[]`) keeps router.tsx's
  // consumption type-stable in the open-core fork - an untyped empty array
  // collapses the Tanstack route-tree types and cascades errors into unrelated
  // routes. The premium package's own descriptor must be assignable to it.
  const typeImport = `import type { PremiumRouteDescriptor } from '../premiumContract';`;

  if (packages.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumRoutes: PremiumRouteDescriptor[] = [];\n`
    );
    return;
  }

  const contributors = packages.filter(p => p.contributions.spaRoutesExport);
  contributors.forEach(p => assertModuleSpecifier(p.contributions.spaRoutesExport, p.name, 'spaRoutesExport'));

  const imports = contributors
    .map((p, i) => `import { spaRoutes as routes${i} } from '${p.contributions.spaRoutesExport}';`)
    .join('\n');

  const exports = contributors.map((_, i) => `  ...routes${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumRoutes: PremiumRouteDescriptor[] = [\n${exports}\n];\n`
  );
}

// --- Generate nav items ---

function generateNavItems(packages) {
  const outPath = join(GENERATED_DIR, 'premiumNavItems.generated.ts');
  // Same annotate-both-forms rule as routes: the core-owned contract keeps the
  // consumer's types identical whether the overlay is present or empty.
  const typeImport = `import type { PremiumNavDescriptor } from '../premiumContract';`;

  if (packages.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumNavItems: PremiumNavDescriptor[] = [];\n`
    );
    return;
  }

  const contributors = packages.filter(p => p.contributions.navItemsExport);
  contributors.forEach(p => assertModuleSpecifier(p.contributions.navItemsExport, p.name, 'navItemsExport'));

  const imports = contributors
    .map((p, i) => `import { navItems as items${i} } from '${p.contributions.navItemsExport}';`)
    .join('\n');

  const exports = contributors.map((_, i) => `  ...items${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumNavItems: PremiumNavDescriptor[] = [\n${exports}\n];\n`
  );
}

// --- Generate route indexing (crawler policy) ---

// An overlay declares which of its contributed routes are crawlable
// (b4mContributions.routeIndexingExport -> a module exporting `routeIndexing`).
// app/robots.ts and app/sitemap.ts consume the generated array: core cannot derive
// the policy itself, and must not name an overlay's surface in this repo. Unlike the
// route/nav glue this is pure data, so the consumers can be server-rendered without
// dragging the overlay's lazy component graph in behind a `lazyImport` thunk.
function generateRouteIndexing(packages) {
  const outPath = join(GENERATED_DIR, 'premiumRouteIndexing.generated.ts');
  // Same annotate-both-forms rule as routes/nav: an untyped empty array would widen
  // to `never[]`/`unknown[]` and break the consumers only in the fork build.
  const typeImport = `import type { PremiumRouteIndexing } from '../premiumContract';`;

  const contributors = packages.filter(p => p.contributions.routeIndexingExport);
  contributors.forEach(p => assertModuleSpecifier(p.contributions.routeIndexingExport, p.name, 'routeIndexingExport'));

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumRouteIndexing: PremiumRouteIndexing[] = [];\n`
    );
    return;
  }

  const imports = contributors
    .map((p, i) => `import { routeIndexing as indexing${i} } from '${p.contributions.routeIndexingExport}';`)
    .join('\n');

  const exports = contributors.map((_, i) => `  indexing${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumRouteIndexing: PremiumRouteIndexing[] = [\n${exports}\n];\n`
  );
}

// --- Generate notebook sidenav slots ---

// A premium package can contribute a full-surface sidenav body that REPLACES the
// default notebook sidenav on ONE of its own appShell routes. The contribution names
// both the route and the module:
//
//   "notebookSidenavExport": { "path": "/<surface>", "exportFrom": "<pkg>/client/sidenav" }
//
// Core STATICALLY imports this generated module (same annotate-both-forms rule as
// routes/nav), so the premium package specifier must live ONLY here - the present form
// names it, the fork emits the empty array and never references the absent package.
//
// The route is the overlay's knowledge, not core's, so it rides in the manifest rather than
// a pathname core names: that is what lets more than one overlay own a surface.
//
// LEGACY STRING FORM (deprecated): a bare specifier with no `path`. It predates the
// per-route list, so it keeps `LEGACY_SIDENAV_PATH` and warns. Delete this branch - and
// the constant - once every overlay declares its own path.
//
// `LEGACY_SIDENAV_PATH` MUST stay equal to the route prefix of the workspace whose id is
// `OPTI_SURFACE` (b4m-core/common/src/surfaces.ts), which that workspace's overlay now contributes
// (workspaceSurfaces). A legacy overlay keeps its nav on hosting routes only while the two match.
const LEGACY_SIDENAV_PATH = '/opti';

// An appShell route path, interpolated raw into a generated string literal and compared
// against `location.pathname`. Narrow on purpose: nothing that could terminate the literal
// or inject code, and each segment must be NON-EMPTY. That last part rejects three shapes
// no real pathname can equal - `/`, a trailing-slash `/x/`, and a protocol-relative-looking `//x`.
//
// LOWER CASE ONLY, deliberately: the consumer compares `path` to `pathname` with `===`, so a
// mis-cased `/Surface` would validate, emit, and then silently never match - the overlay would
// get the default sidenav on its own surface with nothing warning. Rejecting it here is the
// only place that mistake is visible.
const ROUTE_PATH_RE = /^\/[a-z0-9._-]+(\/[a-z0-9._-]+)*$/;

function assertRoutePath(value, pkgName, field) {
  if (
    typeof value !== 'string' ||
    !ROUTE_PATH_RE.test(value) ||
    value.split('/').some(seg => seg === '..' || seg === '.')
  ) {
    throw new Error(
      `[codegen] invalid ${field} path from package "${pkgName}": ` +
        `${JSON.stringify(value)} is not an origin-relative route path of lower-case [a-z0-9/._-]`
    );
  }
}

// Normalize either contribution form to `{ path, spec }`, or null when absent.
function readSidenavContribution(pkg) {
  const value = pkg.contributions.notebookSidenavExport;
  if (!value) return null;
  if (typeof value === 'string') {
    console.warn(
      `[codegen] WARNING: package "${pkg.name}" declares b4mContributions.notebookSidenavExport ` +
        `as a bare specifier; that form is deprecated and assumes "${LEGACY_SIDENAV_PATH}". ` +
        `Declare { "path": "...", "exportFrom": "..." } instead.`
    );
    assertModuleSpecifier(value, pkg.name, 'notebookSidenavExport');
    return { path: LEGACY_SIDENAV_PATH, spec: value };
  }
  assertModuleSpecifier(value.exportFrom, pkg.name, 'notebookSidenavExport.exportFrom');
  assertRoutePath(value.path, pkg.name, 'notebookSidenavExport');
  return { path: value.path, spec: value.exportFrom };
}

function generateNotebookSidenavs(packages) {
  const outPath = join(GENERATED_DIR, 'premiumNotebookSidenavs.generated.ts');
  // The single-slot file this replaced. It is gitignored, so an existing dev or
  // CI tree still has yesterday's copy sitting next to the new one; nothing imports it,
  // but a stale generated file naming an overlay is exactly what the fork build must not
  // find. Drop this sweep once no checkout predates the rename.
  rmSync(join(GENERATED_DIR, 'premiumNotebookSidenav.generated.ts'), { force: true });
  const typeImport = `import type { PremiumNotebookSidenavEntry } from '../premiumContract';`;

  const contributors = packages.map(p => ({ pkg: p, sidenav: readSidenavContribution(p) })).filter(c => c.sidenav);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumNotebookSidenavs: PremiumNotebookSidenavEntry[] = [];\n`
    );
    return;
  }

  // Two overlays claiming one route would make the rendered nav depend on directory order.
  // The first wins - and the loser is DROPPED here rather than left to lose at match time,
  // so the generated file does not carry a dead `dynamic()` import of a module nothing can
  // ever render (which would also pull that overlay into the route's chunk graph).
  const seen = new Map();
  const chosen = [];
  for (const entry of contributors) {
    const prior = seen.get(entry.sidenav.path);
    if (prior) {
      console.warn(
        `[codegen] WARNING: packages "${prior}" and "${entry.pkg.name}" both contribute a notebook ` +
          `sidenav for "${entry.sidenav.path}"; using the first ("${prior}").`
      );
      continue;
    }
    seen.set(entry.sidenav.path, entry.pkg.name);
    chosen.push(entry);
  }

  const imports = chosen
    .map(
      ({ sidenav }, i) =>
        `const Sidenav${i} = dynamic(() => import('${sidenav.spec}').then(m => ({ default: m.default })), { ssr: false });`
    )
    .join('\n');

  const entries = chosen
    .map(({ pkg, sidenav }, i) => `  // Source: ${pkg.name}\n  { path: '${sidenav.path}', component: Sidenav${i} }`)
    .join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}
import dynamic from 'next/dynamic';
${typeImport}

// Each sidenav is lazy-loaded (ssr: false) so a premium surface's bundle stays out of
// every other route - including the routes of the OTHER overlays listed here.
${imports}

export const premiumNotebookSidenavs: PremiumNotebookSidenavEntry[] = [
${entries}
];
`
  );
}

// --- Generate reply accessories ---

// A premium package can render a component at the foot of a completed chat reply
// (b4mContributions.replyAccessoryExport -> a module default-exporting the component).
// Unlike the sidenav this is a list: a reply can carry one accessory per overlay, and
// each decides for itself whether the reply is one it has anything to add to.
function generateReplyAccessories(packages) {
  const outPath = join(GENERATED_DIR, 'premiumReplyAccessories.generated.ts');
  const typeImport = `import type { PremiumReplyAccessory } from '../premiumContract';`;

  const contributors = packages.filter(p => p.contributions.replyAccessoryExport);
  contributors.forEach(p =>
    assertModuleSpecifier(p.contributions.replyAccessoryExport, p.name, 'replyAccessoryExport')
  );

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumReplyAccessories: PremiumReplyAccessory[] = [];\n`
    );
    return;
  }

  const entries = contributors
    .map(
      p => `  // Source: ${p.name} via b4mContributions.replyAccessoryExport
  dynamic(() => import('${p.contributions.replyAccessoryExport}').then(m => ({ default: m.default })), {
    ssr: false,
  })`
    )
    .join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}
import dynamic from 'next/dynamic';
${typeImport}

// Lazy-loaded (ssr: false) so an overlay's bundle is fetched once, not shipped with every chat.
export const premiumReplyAccessories: PremiumReplyAccessory[] = [
${entries},
];
`
  );
}

// --- Generate workspace copy entitlements ---

// Extra entitlements whose holders may keep a fork/snip/clone inside a registered
// workspace (b4mContributions.workspaceCopyEntitlements, `{ "<workspace id>": [keys] }`).
// Core cannot name an overlay's workspace, so the overlay declares the table. Pure data,
// like the localStorage prefixes below: nothing here imports overlay code, so the server
// enforces it with or without a node_modules link. Both halves are validated, so a
// malformed table fails the build instead of quietly granting nothing or the wrong thing.
//
// A grant is only safe if the workspace's own route and API gates admit the same key: the
// copy carries the workspace's surface, so it leaves the main list, and a gate that turns
// its owner away leaves it in no list at all. Those gates live in overlay code this script
// never reads (the route descriptor's requireEntitlement, or an in-page check), so the
// package also declares them as data (b4mContributions.workspaceGateEntitlements, same
// shape: every key the workspace's gates admit) and every grant must appear there. A
// missing or narrower declaration fails the build rather than passing on trust.
const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const ENTITLEMENT_KEY_RE = /^[a-z0-9][a-z0-9:_.-]*$/i;

// Non-null workspace ids core itself registers in CORE_WORKSPACE_SURFACES
// (b4m-core/common/src/surfaces.ts): none, since every workspace past the main list is contributed
// (workspaceSurfaces). Mirrored because install-time codegen only has apps/client/scripts; the test
// reads the source registry. Guarded ids stay in their owning package's workspaceSurfaceIds.
const REGISTERED_WORKSPACE_IDS = [];

// A grant entry may instead be `{ "key", "label", "sessionHref"? }`: the same grant, plus how the
// workspace is named and opened for a user who reaches it only through that key, in place of the
// registry's label and link. Both values reach the UI and the router verbatim, so they are held to
// shapes that cannot carry anything else.
const GRANT_LABEL_MAX = 64;
// One line, no control characters, no leading or trailing whitespace.
const GRANT_LABEL_RE = /^\S(?:[^\p{Cc}\p{Zl}\p{Zp}]*\S)?$/u;
const SESSION_ID_SLOT = '{sessionId}';
// Checked with the slot removed, and the slot may not open the path. The character after the leading
// slash must start a route segment, which rules out a protocol-relative `//host` (an off-site link)
// and a bare `/` that every route would match when the client checks the build ships it.
const GRANT_HREF_RE = /^\/[a-z0-9._~-][a-z0-9._~/?=&%-]*$/i;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Validated display half of one object-form grant entry, its key lowercased like the bare form.
function readGrantDisplay(entry, pkg, workspaceId) {
  const where = `workspaceCopyEntitlements entry for "${workspaceId}" from package "${pkg.name}"`;
  const { key, label, sessionHref, ...extra } = entry;
  if (Object.keys(extra).length > 0) {
    throw new Error(`[codegen] invalid ${where}: unknown field(s) ${JSON.stringify(Object.keys(extra))}`);
  }
  if (typeof key !== 'string' || !ENTITLEMENT_KEY_RE.test(key)) {
    throw new Error(
      `[codegen] invalid ${where}: key ${JSON.stringify(key)} is not an entitlement key of [A-Za-z0-9:_.-]`
    );
  }
  if (typeof label !== 'string' || label.length > GRANT_LABEL_MAX || !GRANT_LABEL_RE.test(label)) {
    throw new Error(
      `[codegen] invalid ${where}: label ${JSON.stringify(label)} must be one trimmed line of at most ` +
        `${GRANT_LABEL_MAX} characters`
    );
  }
  if (
    sessionHref !== undefined &&
    (typeof sessionHref !== 'string' ||
      sessionHref.split(SESSION_ID_SLOT).length !== 2 ||
      sessionHref.startsWith(`/${SESSION_ID_SLOT}`) ||
      !GRANT_HREF_RE.test(sessionHref.replace(SESSION_ID_SLOT, '')))
  ) {
    throw new Error(
      `[codegen] invalid ${where}: sessionHref ${JSON.stringify(sessionHref)} must be a same-origin path ` +
        `of [A-Za-z0-9._~/?=&%-] starting with a route segment and holding exactly one ${SESSION_ID_SLOT}`
    );
  }
  return { key: key.toLowerCase(), label, ...(sessionHref === undefined ? {} : { sessionHref }) };
}

// Validated `{ "<workspace id>": [keys] }` table from one package, keys lowercased to match
// the normalized entitlement list they are compared to. Empty maps when the field is absent.
// `displays` holds the object-form entries, which only the grant table accepts.
function readWorkspaceKeyTable(pkg, field, { allowDisplay = false } = {}) {
  const declared = pkg.contributions[field];
  const table = new Map();
  const displays = new Map();
  if (declared === undefined) return { table, displays };
  if (!isPlainObject(declared)) {
    throw new Error(
      `[codegen] invalid ${field} from package "${pkg.name}": ` +
        `expected an object of workspace id -> entitlement keys, got ${JSON.stringify(declared)}`
    );
  }
  const expected = allowDisplay
    ? 'an array of entitlement keys of [A-Za-z0-9:_.-] or { key, label, sessionHref? } objects'
    : 'an array of entitlement keys of [A-Za-z0-9:_.-]';
  for (const [workspaceId, entries] of Object.entries(declared)) {
    if (!WORKSPACE_ID_RE.test(workspaceId)) {
      throw new Error(
        `[codegen] invalid ${field} workspace id from package "${pkg.name}": ` +
          `${JSON.stringify(workspaceId)} is not of [A-Za-z0-9_-]`
      );
    }
    const keysError = () =>
      new Error(
        `[codegen] invalid ${field} keys for "${workspaceId}" from package "${pkg.name}": ` +
          `expected ${expected}, got ${JSON.stringify(entries)}`
      );
    if (!Array.isArray(entries)) throw keysError();
    const keys = [];
    const shown = [];
    for (const entry of entries) {
      if (allowDisplay && isPlainObject(entry)) {
        const display = readGrantDisplay(entry, pkg, workspaceId);
        if (shown.some(prior => prior.key === display.key)) {
          throw new Error(
            `[codegen] invalid ${field} for "${workspaceId}" from package "${pkg.name}": ` +
              `${JSON.stringify(display.key)} declares a label more than once`
          );
        }
        shown.push(display);
        keys.push(display.key);
        continue;
      }
      if (typeof entry !== 'string' || !ENTITLEMENT_KEY_RE.test(entry)) throw keysError();
      keys.push(entry.toLowerCase());
    }
    table.set(workspaceId, [...new Set(keys)]);
    if (shown.length > 0) displays.set(workspaceId, shown);
  }
  return { table, displays };
}

// Tools a workspace denies to every session whose surface matches (b4mContributions.workspaceDeniedTools,
// `{ "<workspace id>": ["<tool name>"] }`). Pure data, applied at read time and never written onto sessions.
// Native tool names are lowercase, but an MCP id is `${serverName.toLowerCase()}__${originalToolName}`
// (see toolGenerators.ts), so the tool half of a `server__tool` entry keeps the upstream server's case.
// The prefix stays lowercase; the MCP runtime lowercases it. Read-time matching is exact, so a mixed-case
// workspace id (whose surface is compared verbatim) is still rejected below.
const TOOL_NAME_RE = /^[a-z0-9][a-z0-9_.:-]*(__[A-Za-z0-9_.:-]+)?$/;

function generateWorkspaceDeniedTools(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumWorkspaceDeniedTools.generated.ts');
  const typeImport = `import type { WorkspaceDeniedToolsTable } from '@bike4mind/common';`;
  const field = 'workspaceDeniedTools';

  const merged = new Map();
  for (const pkg of packages) {
    const declared = pkg.contributions[field];
    if (declared === undefined) continue;
    if (!isPlainObject(declared)) {
      throw new Error(
        `[codegen] invalid ${field} from package "${pkg.name}": ` +
          `expected an object of workspace id -> tool names, got ${JSON.stringify(declared)}`
      );
    }
    for (const [workspaceId, tools] of Object.entries(declared)) {
      if (!WORKSPACE_ID_RE.test(workspaceId)) {
        throw new Error(
          `[codegen] invalid ${field} workspace id from package "${pkg.name}": ` +
            `${JSON.stringify(workspaceId)} is not of [A-Za-z0-9_-]`
        );
      }
      if (workspaceId !== workspaceId.toLowerCase()) {
        throw new Error(
          `[codegen] invalid ${field} workspace id from package "${pkg.name}": ` +
            `${JSON.stringify(workspaceId)} must be lowercase, because surface ids are matched exactly`
        );
      }
      if (!Array.isArray(tools) || !tools.every(tool => typeof tool === 'string' && TOOL_NAME_RE.test(tool))) {
        throw new Error(
          `[codegen] invalid ${field} tools for "${workspaceId}" from package "${pkg.name}": ` +
            `expected an array of lowercase tool names or \`server__tool\` MCP ids, got ${JSON.stringify(tools)}`
        );
      }
      const list = merged.get(workspaceId) ?? [];
      for (const tool of tools) {
        if (!list.includes(tool)) list.push(tool);
      }
      merged.set(workspaceId, list);
    }
  }

  const entries = [...merged].map(
    ([workspaceId, tools]) =>
      `  ${JSON.stringify(workspaceId)}: [${tools.map(tool => JSON.stringify(tool)).join(', ')}],`
  );
  const body = entries.length === 0 ? '{}' : `{\n${entries.join('\n')}\n}`;
  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumWorkspaceDeniedTools: WorkspaceDeniedToolsTable = ${body};\n`
  );
}

// The workspaces a package registers beyond core's main list (b4mContributions.workspaceSurfaces, an
// array of WorkspaceSurface rows as data, `sessionHref` a template holding one `{sessionId}`). Pure data,
// so every consumer (client, API routes, workers) reads the same table without an overlay link.
const SURFACE_FIELDS = new Set([
  'id',
  'label',
  'iconKey',
  'routePrefix',
  'sessionHref',
  'requiredEntitlement',
  'accessTags',
  'movable',
  'hideable',
  'toolNamePrefix',
  'primaryNav',
]);
const ICON_KEY_RE = /^[a-z0-9][a-z0-9_-]*$/;
const ACCESS_TAG_RE = /^[a-z0-9][a-z0-9:_.-]*$/i;
const TOOL_PREFIX_RE = /^[a-z0-9][a-z0-9_.:-]*$/;
// A route prefix is a path with no query: the client matches it against route paths.
const ROUTE_PREFIX_RE = /^\/[a-z0-9._~-][a-z0-9._~/-]*$/i;

function isLabel(value) {
  return typeof value === 'string' && value.length <= GRANT_LABEL_MAX && GRANT_LABEL_RE.test(value);
}

function contributedSurfaceIds(pkg) {
  const declared = pkg.contributions.workspaceSurfaces;
  return Array.isArray(declared) ? declared.map(entry => entry?.id).filter(id => typeof id === 'string') : [];
}

// Validated row of one workspaceSurfaces entry, keys and tags lowercased like the grant tables.
function readWorkspaceSurface(entry, pkg) {
  const where = `workspaceSurfaces entry ${JSON.stringify(entry?.id)} from package "${pkg.name}"`;
  const fail = detail => new Error(`[codegen] invalid ${where}: ${detail}`);
  if (!isPlainObject(entry)) throw fail(`expected an object, got ${JSON.stringify(entry)}`);
  const unknown = Object.keys(entry).filter(key => !SURFACE_FIELDS.has(key));
  if (unknown.length > 0) throw fail(`unknown field(s) ${JSON.stringify(unknown)}`);
  const { id, label, iconKey, routePrefix, sessionHref, requiredEntitlement, accessTags, movable, hideable } = entry;
  const { toolNamePrefix, primaryNav } = entry;
  if (typeof id !== 'string' || !WORKSPACE_ID_RE.test(id) || id !== id.toLowerCase() || RESERVED_OBJECT_KEYS.has(id)) {
    throw fail('id must be a lowercase workspace id of [a-z0-9_-]');
  }
  if (!isLabel(label)) throw fail(`label must be one trimmed line of at most ${GRANT_LABEL_MAX} characters`);
  if (typeof iconKey !== 'string' || !ICON_KEY_RE.test(iconKey)) throw fail('iconKey must be of [a-z0-9_-]');
  if (typeof routePrefix !== 'string' || !ROUTE_PREFIX_RE.test(routePrefix)) {
    throw fail(`routePrefix ${JSON.stringify(routePrefix)} must be a same-origin path with no query`);
  }
  // Admin pages are matched by path prefix too; a workspace there would claim them.
  if (/^\/admin(\/|$)/i.test(routePrefix)) throw fail('routePrefix must not sit under /admin');
  if (
    typeof sessionHref !== 'string' ||
    sessionHref.split(SESSION_ID_SLOT).length !== 2 ||
    sessionHref.startsWith(`/${SESSION_ID_SLOT}`) ||
    !GRANT_HREF_RE.test(sessionHref.replace(SESSION_ID_SLOT, ''))
  ) {
    throw fail(
      `sessionHref ${JSON.stringify(sessionHref)} must be a same-origin path of [A-Za-z0-9._~/?=&%-] ` +
        `starting with a route segment and holding exactly one ${SESSION_ID_SLOT}`
    );
  }
  if (
    requiredEntitlement !== null &&
    (typeof requiredEntitlement !== 'string' || !ENTITLEMENT_KEY_RE.test(requiredEntitlement))
  ) {
    throw fail('requiredEntitlement must be null or an entitlement key of [A-Za-z0-9:_.-]');
  }
  if (
    accessTags !== undefined &&
    (!Array.isArray(accessTags) || !accessTags.every(tag => typeof tag === 'string' && ACCESS_TAG_RE.test(tag)))
  ) {
    throw fail('accessTags must be an array of tags of [A-Za-z0-9:_.-]');
  }
  if (typeof movable !== 'boolean' || typeof hideable !== 'boolean')
    throw fail('movable and hideable must be booleans');
  if (toolNamePrefix !== undefined && (typeof toolNamePrefix !== 'string' || !TOOL_PREFIX_RE.test(toolNamePrefix))) {
    throw fail('toolNamePrefix must be a lowercase tool-name prefix');
  }
  if (primaryNav !== undefined) {
    const { label: navLabel, logoTarget, ...extra } = isPlainObject(primaryNav) ? primaryNav : { label: undefined };
    if (!isPlainObject(primaryNav) || Object.keys(extra).length > 0 || !isLabel(navLabel)) {
      throw fail('primaryNav must be { label, logoTarget? } with a one-line label');
    }
    if (logoTarget !== undefined && typeof logoTarget !== 'boolean')
      throw fail('primaryNav.logoTarget must be a boolean');
  }
  return {
    id,
    label,
    iconKey,
    routePrefix,
    sessionHref,
    requiredEntitlement: requiredEntitlement === null ? null : requiredEntitlement.toLowerCase(),
    ...(accessTags === undefined ? {} : { accessTags: [...new Set(accessTags.map(tag => tag.toLowerCase()))] }),
    movable,
    hideable,
    ...(toolNamePrefix === undefined ? {} : { toolNamePrefix }),
    ...(primaryNav === undefined
      ? {}
      : { primaryNav: { label: primaryNav.label, ...(primaryNav.logoTarget ? { logoTarget: true } : {}) } }),
  };
}

function generateWorkspaceSurfaces(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumWorkspaceSurfaces.generated.ts');
  const rows = [];
  const owners = new Map();
  for (const pkg of packages) {
    const declared = pkg.contributions.workspaceSurfaces;
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) {
      throw new Error(
        `[codegen] invalid workspaceSurfaces from package "${pkg.name}": expected an array, got ${JSON.stringify(declared)}`
      );
    }
    for (const entry of declared) {
      const row = readWorkspaceSurface(entry, pkg);
      if (owners.has(row.id)) {
        throw new Error(
          `[codegen] duplicate workspaceSurfaces id "${row.id}": declared by both "${owners.get(row.id)}" and "${pkg.name}"`
        );
      }
      owners.set(row.id, pkg.name);
      rows.push(row);
    }
  }
  const logoTargets = rows.filter(row => row.primaryNav?.logoTarget).map(row => row.id);
  if (logoTargets.length > 1) {
    throw new Error(
      `[codegen] more than one workspaceSurfaces entry sets primaryNav.logoTarget: ${logoTargets.join(', ')}`
    );
  }
  const body = rows.length === 0 ? '[]' : JSON.stringify(rows, null, 2);
  writeFile(
    outPath,
    `${GENERATED_BANNER}\nimport { buildWorkspaceSurfaces, type WorkspaceSurfaceTable } from '@bike4mind/common';\n\n` +
      `export const premiumWorkspaceSurfaces: WorkspaceSurfaceTable = buildWorkspaceSurfaces(${body});\n`
  );
}

function generateWorkspaceCopyEntitlements(packages) {
  const outPath = join(GENERATED_DIR, 'premiumWorkspaceCopyEntitlements.generated.ts');
  const typeImport = `import type { PremiumWorkspaceCopyEntitlements } from '../premiumContract';`;
  const displaysOutPath = join(GENERATED_DIR, 'premiumWorkspaceGrantDisplays.generated.ts');
  const displaysTypeImport = `import type { PremiumWorkspaceGrantDisplays } from '../premiumContract';`;

  const merged = new Map();
  // workspace id -> [{ display, from }], in package then declaration order.
  const mergedDisplays = new Map();
  for (const pkg of packages) {
    const { table: grants, displays } = readWorkspaceKeyTable(pkg, 'workspaceCopyEntitlements', { allowDisplay: true });
    const { table: gates } = readWorkspaceKeyTable(pkg, 'workspaceGateEntitlements');
    for (const [workspaceId, keys] of grants) {
      const admitted = gates.get(workspaceId) ?? [];
      const stranded = keys.filter(key => !admitted.includes(key));
      if (stranded.length > 0) {
        throw new Error(
          `[codegen] workspaceCopyEntitlements from package "${pkg.name}" grants ${JSON.stringify(stranded)} ` +
            `for workspace "${workspaceId}", but its workspaceGateEntitlements["${workspaceId}"] does not admit them. ` +
            `A copy kept in a workspace whose route or API gate refuses its owner is stranded: it leaves the ` +
            `main list and opens nowhere. Widen the workspace's gates to admit the key and list it in ` +
            `workspaceGateEntitlements, or drop the grant.`
        );
      }
      const list = merged.get(workspaceId) ?? [];
      for (const key of keys) {
        if (!list.includes(key)) list.push(key);
      }
      merged.set(workspaceId, list);
    }
    // A key two packages show differently has no right answer, so the build refuses to pick one.
    for (const [workspaceId, shown] of displays) {
      const list = mergedDisplays.get(workspaceId) ?? [];
      for (const display of shown) {
        const prior = list.find(item => item.display.key === display.key);
        if (!prior) {
          list.push({ display, from: pkg.name });
          continue;
        }
        if (prior.display.label !== display.label || prior.display.sessionHref !== display.sessionHref) {
          throw new Error(
            `[codegen] workspaceCopyEntitlements for "${workspaceId}" shows ${JSON.stringify(display.key)} ` +
              `differently in packages "${prior.from}" and "${pkg.name}"; declare its label and sessionHref in one.`
          );
        }
      }
      mergedDisplays.set(workspaceId, list);
    }
  }

  const entries = [...merged].map(
    ([workspaceId, keys]) => `  ${JSON.stringify(workspaceId)}: [${keys.map(key => JSON.stringify(key)).join(', ')}],`
  );
  const body = entries.length === 0 ? '{}' : `{\n${entries.join('\n')}\n}`;

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumWorkspaceCopyEntitlements: PremiumWorkspaceCopyEntitlements = ${body};\n`
  );

  const displayEntries = [...mergedDisplays].map(
    ([workspaceId, list]) =>
      `  ${JSON.stringify(workspaceId)}: [${list.map(item => JSON.stringify(item.display)).join(', ')}],`
  );
  const displaysBody = displayEntries.length === 0 ? '{}' : `{\n${displayEntries.join('\n')}\n}`;

  writeFile(
    displaysOutPath,
    `${GENERATED_BANNER}\n${displaysTypeImport}\n\nexport const premiumWorkspaceGrantDisplays: PremiumWorkspaceGrantDisplays = ${displaysBody};\n`
  );
}

// --- Generate tool display labels ---

// Display names for overlay LLM tools (b4mContributions.toolDisplayLabels, `{ "<tool id>": "Label" }`),
// so a reply's tool chips never show a raw id. Pure data like the grants above. Labels reach the UI
// verbatim, so they are held to the grant label's shape.
const TOOL_ID_RE = /^[a-z0-9][a-z0-9_.-]*$/i;

function generateToolDisplayLabels(packages) {
  generateToolStringMap(packages, {
    key: 'toolDisplayLabels',
    file: 'premiumToolDisplayLabels.generated.ts',
    typeName: 'PremiumToolDisplayLabels',
    exportName: 'premiumToolDisplayLabels',
  });
}

// Loading copy shown while an overlay tool runs (b4mContributions.toolRunningCopy), same shape and limits.
function generateToolRunningCopy(packages) {
  generateToolStringMap(packages, {
    key: 'toolRunningCopy',
    file: 'premiumToolRunningCopy.generated.ts',
    typeName: 'PremiumToolRunningCopy',
    exportName: 'premiumToolRunningCopy',
  });
}

function generateToolStringMap(packages, { key, file, typeName, exportName }) {
  const outPath = join(GENERATED_DIR, file);
  const typeImport = `import type { ${typeName} } from '../premiumContract';`;

  // tool id -> { label, from }
  const merged = new Map();
  for (const pkg of packages) {
    const declared = pkg.contributions[key];
    if (declared === undefined) continue;
    if (!isPlainObject(declared)) {
      throw new Error(
        `[codegen] invalid ${key} from package "${pkg.name}": ` +
          `expected an object of tool id -> label, got ${JSON.stringify(declared)}`
      );
    }
    for (const [toolId, label] of Object.entries(declared)) {
      if (!TOOL_ID_RE.test(toolId)) {
        throw new Error(
          `[codegen] invalid ${key} tool id from package "${pkg.name}": ` +
            `${JSON.stringify(toolId)} is not of [A-Za-z0-9_.-]`
        );
      }
      if (typeof label !== 'string' || label.length > GRANT_LABEL_MAX || !GRANT_LABEL_RE.test(label)) {
        throw new Error(
          `[codegen] invalid ${key} label for "${toolId}" from package "${pkg.name}": ` +
            `${JSON.stringify(label)} must be one trimmed line of at most ${GRANT_LABEL_MAX} characters`
        );
      }
      const prior = merged.get(toolId);
      if (prior && prior.label !== label) {
        throw new Error(
          `[codegen] ${key} names "${toolId}" differently in packages "${prior.from}" and ` +
            `"${pkg.name}"; declare its label in one.`
        );
      }
      if (!prior) merged.set(toolId, { label, from: pkg.name });
    }
  }

  const entries = [...merged].map(([toolId, { label }]) => `  ${JSON.stringify(toolId)}: ${JSON.stringify(label)},`);
  const body = entries.length === 0 ? '{}' : `{\n${entries.join('\n')}\n}`;

  writeFile(outPath, `${GENERATED_BANNER}\n${typeImport}\n\nexport const ${exportName}: ${typeName} = ${body};\n`);
}

// --- Generate system prompt categories ---

// Admin system prompt categories (b4mContributions.systemPromptCategories, `{ "<value>": "Label" }`),
// registered by server-utils' lib/systemPrompts/registerContributedSystemPromptCategories.ts. The value
// and label rules must stay in sync with registerSystemPromptCategories in @bike4mind/common, which
// also skips a value a core category already uses (not checked here: a package may still contribute
// one while core lists it).
const SYSTEM_PROMPT_CATEGORY_VALUE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SYSTEM_PROMPT_CATEGORY_LABEL_MAX = 60;
// GRANT_LABEL_RE plus no format characters (bidi overrides included) other than the zero-width joiners.
const SYSTEM_PROMPT_CATEGORY_LABEL_RE = /^[^\s\p{Cc}\p{Zl}\p{Zp}](?:[^\p{Cc}\p{Zl}\p{Zp}]*[^\s\p{Cc}\p{Zl}\p{Zp}])?$/u;
const SYSTEM_PROMPT_CATEGORY_LABEL_FORMAT_CHAR_RE = /(?![\u200C\u200D])\p{Cf}/u;

function generateSystemPromptCategories(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumSystemPromptCategories.generated.ts');
  const typeImport = `import type { SystemPromptCategoryContribution } from '@bike4mind/common';`;
  const fail = (pkg, detail) => {
    throw new Error(`[codegen] invalid systemPromptCategories from package "${pkg.name}": ${detail}`);
  };

  // value -> { label, from }
  const merged = new Map();
  for (const pkg of packages) {
    const declared = pkg.contributions.systemPromptCategories;
    if (declared === undefined) continue;
    if (!isPlainObject(declared)) fail(pkg, `expected an object of value -> label, got ${JSON.stringify(declared)}`);
    for (const [value, label] of Object.entries(declared)) {
      if (!SYSTEM_PROMPT_CATEGORY_VALUE_RE.test(value) || RESERVED_OBJECT_KEYS.has(value)) {
        fail(pkg, `value ${JSON.stringify(value)} must match ${SYSTEM_PROMPT_CATEGORY_VALUE_RE}`);
      }
      if (
        typeof label !== 'string' ||
        label.length > SYSTEM_PROMPT_CATEGORY_LABEL_MAX ||
        !SYSTEM_PROMPT_CATEGORY_LABEL_RE.test(label) ||
        SYSTEM_PROMPT_CATEGORY_LABEL_FORMAT_CHAR_RE.test(label)
      ) {
        fail(
          pkg,
          `label for "${value}" ${JSON.stringify(label)} must be one trimmed line of at most ` +
            `${SYSTEM_PROMPT_CATEGORY_LABEL_MAX} characters`
        );
      }
      const prior = merged.get(value);
      if (prior && prior.label !== label) {
        throw new Error(
          `[codegen] systemPromptCategories names "${value}" differently in packages "${prior.from}" and ` +
            `"${pkg.name}"; declare its label in one.`
        );
      }
      if (!prior) merged.set(value, { label, from: pkg.name });
    }
  }

  const rows = [...merged].map(([value, { label }]) => ({ value, label }));
  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumSystemPromptCategories: readonly SystemPromptCategoryContribution[] = ${JSON.stringify(rows, null, 2)};\n`
  );
}

// Tools the Skill Market scan holds for human review (b4mContributions.highRiskTools), added to
// DEFAULT_HIGH_RISK_TOOLS by registerHighRiskTools in apps/client/server/skillMarket/scanRules.ts,
// which also drops a name outside the known tool catalog. Pure data like the labels above.
function generateHighRiskTools(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumHighRiskTools.generated.ts');
  const fail = (pkg, detail) => {
    throw new Error(`[codegen] invalid highRiskTools from package "${pkg.name}": ${detail}`);
  };
  const names = new Set();
  for (const pkg of packages) {
    const declared = pkg.contributions.highRiskTools;
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) fail(pkg, `expected an array of tool names, got ${JSON.stringify(declared)}`);
    for (const name of declared) {
      if (typeof name !== 'string' || !TOOL_ID_RE.test(name)) {
        fail(pkg, `tool name ${JSON.stringify(name)} must match ${TOOL_ID_RE}`);
      }
      names.add(name);
    }
  }
  writeFile(
    outPath,
    `${GENERATED_BANNER}\nexport const premiumHighRiskTools: readonly string[] = ${JSON.stringify([...names], null, 2)};\n`
  );
}

// Integration names the audit log accepts on write (b4mContributions.integrationAuditNames),
// registered by packages/server-utils/src/integrations/registerContributedIntegrationAuditNames.ts.
// The pattern must stay in sync with INTEGRATION_AUDIT_NAME_RE in IntegrationAuditLogModel.ts.
const INTEGRATION_AUDIT_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

function generateIntegrationAuditNames(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumIntegrationAuditNames.generated.ts');
  const fail = (pkg, detail) => {
    throw new Error(`[codegen] invalid integrationAuditNames from package "${pkg.name}": ${detail}`);
  };
  const names = new Set();
  for (const pkg of packages) {
    const declared = pkg.contributions.integrationAuditNames;
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) fail(pkg, `expected an array of names, got ${JSON.stringify(declared)}`);
    for (const name of declared) {
      if (typeof name !== 'string' || !INTEGRATION_AUDIT_NAME_RE.test(name)) {
        fail(pkg, `name ${JSON.stringify(name)} must match ${INTEGRATION_AUDIT_NAME_RE}`);
      }
      names.add(name);
    }
  }
  writeFile(
    outPath,
    `${GENERATED_BANNER}\nexport const premiumIntegrationAuditNames: readonly string[] = ${JSON.stringify([...names], null, 2)};\n`
  );
}

// --- Generate entitlement grants ---

// Entitlement registry rows (b4mContributions.entitlementGrants), added to the built-in rows in
// lib/entitlements/registry.ts. Pure data like the labels above. Keys must already be normalized,
// since the registry matches on the lowercase form. The built-in rows are TypeScript this script
// cannot load, so a collision with them is dropped by mergeContributedRows instead of failing here.
const GRANT_KEY_RE = /^[a-z0-9][a-z0-9:_-]*$/;
// Must stay in sync with isReservedContributionKey and MAX_CONTRIBUTED_SIGNUP_CREDITS in the registry.
const isReservedGrantKey = key =>
  key === 'base' ||
  key.startsWith('datalake:') ||
  key.startsWith('embed:') ||
  key.startsWith('source:') ||
  key === 'customer' ||
  key === 'pending-free-credits' ||
  key === 'plan:paid';
const MAX_CONTRIBUTED_SIGNUP_CREDITS = 250_000;
const ENTITLEMENT_GRANT_FIELDS = ['tagGrants', 'impliedEntitlements', 'signupCredits', 'internalStaffEntitlements'];

function generateEntitlementGrants(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumEntitlementGrants.generated.ts');
  const typeImport = `import type { PremiumEntitlementGrants } from '@bike4mind/common';`;

  const fail = (pkg, detail) => {
    throw new Error(`[codegen] invalid entitlementGrants from package "${pkg.name}": ${detail}`);
  };
  const readKey = (pkg, where, value) => {
    if (typeof value !== 'string' || !GRANT_KEY_RE.test(value)) {
      fail(pkg, `${where} ${JSON.stringify(value)} must be lowercase and match ${GRANT_KEY_RE}`);
    }
    if (isReservedGrantKey(value)) fail(pkg, `${where} ${JSON.stringify(value)} is reserved`);
    return value;
  };
  const readKeyList = (pkg, where, value) => {
    if (!Array.isArray(value) || value.length === 0) fail(pkg, `${where} must be a non-empty array of keys`);
    return [...new Set(value.map(key => readKey(pkg, where, key)))];
  };
  const readRows = (pkg, field, value) => {
    if (!Array.isArray(value)) fail(pkg, `${field} must be an array`);
    return value.map(row => {
      if (!isPlainObject(row)) fail(pkg, `${field} rows must be objects, got ${JSON.stringify(row)}`);
      return row;
    });
  };
  // One value per id across every package; an identical repeat collapses, a different one fails.
  const claim = (table, field, id, value, pkg) => {
    const prior = table.get(id);
    if (prior && JSON.stringify(prior.value) !== JSON.stringify(value)) {
      throw new Error(
        `[codegen] entitlementGrants.${field} gives "${id}" different values in packages "${prior.from}" and ` +
          `"${pkg.name}"; declare it in one.`
      );
    }
    if (!prior) table.set(id, { value, from: pkg.name });
  };

  const tagGrants = new Map();
  const tagOfKey = new Map();
  const implied = new Map();
  const signupCredits = new Map();
  const internalStaff = new Set();
  for (const pkg of packages) {
    const declared = pkg.contributions.entitlementGrants;
    if (declared === undefined) continue;
    if (!isPlainObject(declared)) fail(pkg, `expected an object, got ${JSON.stringify(declared)}`);
    for (const field of Object.keys(declared)) {
      if (!ENTITLEMENT_GRANT_FIELDS.includes(field)) fail(pkg, `unknown field ${JSON.stringify(field)}`);
    }
    if (declared.tagGrants !== undefined) {
      for (const row of readRows(pkg, 'tagGrants', declared.tagGrants)) {
        const tag = readKey(pkg, 'tagGrants tag', row.tag);
        const keys = readKeyList(pkg, `tagGrants entitlements for "${tag}"`, row.entitlements).sort();
        claim(tagGrants, 'tagGrants', tag, keys, pkg);
        for (const key of keys) {
          const other = tagOfKey.get(key);
          if (other && other.tag !== tag) {
            throw new Error(
              `[codegen] entitlementGrants.tagGrants grants "${key}" from tag "${other.tag}" (package "${other.from}") ` +
                `and tag "${tag}" (package "${pkg.name}"); a key has one granting tag.`
            );
          }
          tagOfKey.set(key, { tag, from: pkg.name });
        }
      }
    }
    if (declared.impliedEntitlements !== undefined) {
      for (const row of readRows(pkg, 'impliedEntitlements', declared.impliedEntitlements)) {
        const ifHeld = readKey(pkg, 'impliedEntitlements ifHeld', row.ifHeld);
        const keys = readKeyList(pkg, `impliedEntitlements alsoGrant for "${ifHeld}"`, row.alsoGrant).sort();
        claim(implied, 'impliedEntitlements', ifHeld, keys, pkg);
      }
    }
    if (declared.signupCredits !== undefined) {
      for (const row of readRows(pkg, 'signupCredits', declared.signupCredits)) {
        const key = readKey(pkg, 'signupCredits key', row.key);
        if (!Number.isInteger(row.credits) || row.credits <= 0 || row.credits > MAX_CONTRIBUTED_SIGNUP_CREDITS) {
          fail(
            pkg,
            `signupCredits for "${key}" must be an integer from 1 to ${MAX_CONTRIBUTED_SIGNUP_CREDITS}, ` +
              `got ${JSON.stringify(row.credits)}`
          );
        }
        claim(signupCredits, 'signupCredits', key, row.credits, pkg);
      }
    }
    if (declared.internalStaffEntitlements !== undefined) {
      for (const key of readKeyList(pkg, 'internalStaffEntitlements', declared.internalStaffEntitlements)) {
        internalStaff.add(key);
      }
    }
  }

  // Built-in grants are invisible here, so an implication may only start from a key a contribution grants.
  const granted = new Set([...tagOfKey.keys(), ...internalStaff]);
  const grounded = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const [ifHeld, { value }] of implied) {
      if (grounded.has(ifHeld) || !granted.has(ifHeld)) continue;
      grounded.add(ifHeld);
      for (const key of value) granted.add(key);
      grew = true;
    }
  }
  for (const [ifHeld, { from }] of implied) {
    if (!grounded.has(ifHeld)) {
      fail({ name: from }, `impliedEntitlements ifHeld "${ifHeld}" is not granted by any contributed row`);
    }
  }
  for (const [key, { from }] of signupCredits) {
    if (!internalStaff.has(key)) {
      fail({ name: from }, `signupCredits key "${key}" must be a contributed internalStaffEntitlements key`);
    }
  }

  const grants = {};
  if (tagGrants.size > 0) grants.tagGrants = [...tagGrants].map(([tag, { value }]) => ({ tag, entitlements: value }));
  if (implied.size > 0) {
    grants.impliedEntitlements = [...implied].map(([ifHeld, { value }]) => ({ ifHeld, alsoGrant: value }));
  }
  if (signupCredits.size > 0) {
    grants.signupCredits = [...signupCredits].map(([key, { value }]) => ({ key, credits: value }));
  }
  if (internalStaff.size > 0) grants.internalStaffEntitlements = [...internalStaff].sort();

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumEntitlementGrants: PremiumEntitlementGrants = ${JSON.stringify(grants, null, 2)};\n`
  );
}

// --- Generate API-key scopes ---

// API-key scopes (b4mContributions.apiKeyScopes), merged into the built-in catalog in
// constants/apiKeyScopes.ts. Like the grants above, the built-in rows are TypeScript this script
// cannot load, so a collision with them is resolved by the merge in that module, not here.
const API_KEY_SCOPE_VALUE_RE = /^[a-z0-9][a-z0-9-]*:[a-z0-9-]+$/;
// isWellFormedApiKeyScope (@bike4mind/common) caps stored values at this length.
const API_KEY_SCOPE_VALUE_MAX = 100;
// Resources bound to privileged or dedicated-flow keys; a contributed scope may not join them.
const RESERVED_API_KEY_SCOPE_RESOURCES = ['admin', 'cc-bridge', 'embed', 'datalake'];
const API_KEY_SCOPE_FIELDS = ['value', 'label', 'description', 'endpoints', 'requiredEntitlement'];
const API_KEY_SCOPE_DESCRIPTION_MAX = 200;
const API_KEY_SCOPE_ENDPOINTS_MAX = 50;
const API_KEY_SCOPE_ENDPOINT_RE = /^(GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9._~:/{}-]*$/;
const API_KEY_SCOPE_ENDPOINT_MAX = 160;

function generateApiKeyScopes(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumApiKeyScopes.generated.ts');
  const typeImport = `import type { PremiumApiKeyScope } from '@bike4mind/common';`;

  const fail = (pkg, detail) => {
    throw new Error(`[codegen] invalid apiKeyScopes from package "${pkg.name}": ${detail}`);
  };
  const readText = (pkg, where, value, max) => {
    if (typeof value !== 'string' || value.length > max || !GRANT_LABEL_RE.test(value) || /\p{Cc}/u.test(value)) {
      fail(pkg, `${where} must be 1-${max} characters with no control characters or edge whitespace`);
    }
    return value;
  };

  const scopes = new Map();
  for (const pkg of packages) {
    const declared = pkg.contributions.apiKeyScopes;
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) fail(pkg, `expected an array, got ${JSON.stringify(declared)}`);
    for (const entry of declared) {
      if (!isPlainObject(entry)) fail(pkg, `rows must be objects, got ${JSON.stringify(entry)}`);
      for (const field of Object.keys(entry)) {
        if (!API_KEY_SCOPE_FIELDS.includes(field)) fail(pkg, `unknown field ${JSON.stringify(field)}`);
      }
      const { value } = entry;
      if (typeof value !== 'string' || !API_KEY_SCOPE_VALUE_RE.test(value)) {
        fail(pkg, `value ${JSON.stringify(value)} must match ${API_KEY_SCOPE_VALUE_RE}`);
      }
      if (value.length > API_KEY_SCOPE_VALUE_MAX) {
        fail(pkg, `value ${JSON.stringify(value)} must be at most ${API_KEY_SCOPE_VALUE_MAX} characters`);
      }
      if (RESERVED_API_KEY_SCOPE_RESOURCES.includes(value.slice(0, value.indexOf(':')))) {
        fail(pkg, `value ${JSON.stringify(value)} uses a reserved resource`);
      }
      const row = {
        value,
        label: readText(pkg, `label of "${value}"`, entry.label, GRANT_LABEL_MAX),
        description: readText(pkg, `description of "${value}"`, entry.description, API_KEY_SCOPE_DESCRIPTION_MAX),
        endpoints: [],
      };
      if (!Array.isArray(entry.endpoints) || entry.endpoints.length > API_KEY_SCOPE_ENDPOINTS_MAX) {
        fail(pkg, `endpoints of "${value}" must be an array of at most ${API_KEY_SCOPE_ENDPOINTS_MAX} lines`);
      }
      for (const line of entry.endpoints) {
        if (
          typeof line !== 'string' ||
          line.length > API_KEY_SCOPE_ENDPOINT_MAX ||
          !API_KEY_SCOPE_ENDPOINT_RE.test(line)
        ) {
          fail(pkg, `endpoint ${JSON.stringify(line)} of "${value}" must look like "GET /api/path"`);
        }
        row.endpoints.push(line);
      }
      if (entry.requiredEntitlement !== undefined) {
        if (typeof entry.requiredEntitlement !== 'string' || !GRANT_KEY_RE.test(entry.requiredEntitlement)) {
          fail(pkg, `requiredEntitlement of "${value}" must be lowercase and match ${GRANT_KEY_RE}`);
        }
        row.requiredEntitlement = entry.requiredEntitlement;
      }

      const prior = scopes.get(value);
      if (prior && JSON.stringify(prior.row) !== JSON.stringify(row)) {
        throw new Error(
          `[codegen] apiKeyScopes gives "${value}" different rows in packages "${prior.from}" and "${pkg.name}"; ` +
            `declare it in one.`
        );
      }
      if (!prior) scopes.set(value, { row, from: pkg.name });
    }
  }

  const rows = [...scopes.values()].map(({ row }) => row);
  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumApiKeyScopes: readonly PremiumApiKeyScope[] = ${JSON.stringify(rows, null, 2)};\n`
  );
}

// --- Generate MCP tool manifest ---

// Overlays declare the REST operations an MCP client may expose as tools
// (b4mContributions.mcpTools). Pure data, so nothing here imports overlay code; GET /api/mcp/tools
// serves it and the CLI turns each entry into a tool.
const MCP_TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,63}$/;
const MCP_TOOL_PATH_RE = /^\/api\/premium-[a-z0-9][a-z0-9-]*\/[A-Za-z0-9._~/{}-]*$/;
const MCP_TOOL_METHODS = ['GET', 'POST', 'PATCH'];
const MCP_TOOL_FIELDS = [
  'name',
  'title',
  'description',
  'method',
  'path',
  'requiredScopes',
  'requiredEntitlement',
  'params',
];
const MCP_PARAM_FIELDS = ['name', 'type', 'enum', 'description', 'required', 'in'];
const MCP_PARAM_TYPES = ['string', 'number', 'boolean', 'enum', 'object'];
const MCP_PARAM_LOCATIONS = ['path', 'query', 'body'];
const MCP_PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MCP_TEXT_MAX = 1000;
const MCP_TOOLS_MAX = 200;
const MCP_PARAMS_MAX = 50;

function generateMcpTools(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumMcpTools.generated.ts');
  const typeImport = `import type { PremiumMcpTool } from '@bike4mind/common';`;

  const fail = (pkg, detail) => {
    throw new Error(`[codegen] invalid mcpTools from package "${pkg.name}": ${detail}`);
  };
  const readText = (pkg, where, value) => {
    if (
      typeof value !== 'string' ||
      value.length > MCP_TEXT_MAX ||
      !GRANT_LABEL_RE.test(value) ||
      /\p{Cc}/u.test(value)
    ) {
      fail(pkg, `${where} must be 1-${MCP_TEXT_MAX} characters with no control characters or edge whitespace`);
    }
    return value;
  };

  const declaredScopes = new Map();
  for (const pkg of packages) {
    const scopes = pkg.contributions.apiKeyScopes;
    if (!Array.isArray(scopes)) continue;
    for (const scope of scopes) {
      if (isPlainObject(scope) && typeof scope.value === 'string') {
        declaredScopes.set(scope.value, scope.requiredEntitlement);
      }
    }
  }

  const tools = new Map();
  for (const pkg of packages) {
    const declared = pkg.contributions.mcpTools;
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) fail(pkg, `expected an array, got ${JSON.stringify(declared)}`);
    for (const entry of declared) {
      if (!isPlainObject(entry)) fail(pkg, `rows must be objects, got ${JSON.stringify(entry)}`);
      for (const field of Object.keys(entry)) {
        if (!MCP_TOOL_FIELDS.includes(field)) fail(pkg, `unknown field ${JSON.stringify(field)}`);
      }
      const { name } = entry;
      if (typeof name !== 'string' || !MCP_TOOL_NAME_RE.test(name)) {
        fail(pkg, `name ${JSON.stringify(name)} must match ${MCP_TOOL_NAME_RE}`);
      }
      if (tools.has(name)) {
        fail(pkg, `name "${name}" is already declared by package "${tools.get(name).from}"; names must be unique`);
      }
      if (!MCP_TOOL_METHODS.includes(entry.method)) {
        fail(pkg, `method of "${name}" must be one of ${MCP_TOOL_METHODS.join(', ')}`);
      }
      const { path } = entry;
      if (typeof path !== 'string' || path.length > MCP_TEXT_MAX || !MCP_TOOL_PATH_RE.test(path)) {
        fail(
          pkg,
          `path ${JSON.stringify(path)} of "${name}" must start with /api/premium-<overlay>/ and match ${MCP_TOOL_PATH_RE}`
        );
      }
      if (
        !Array.isArray(entry.requiredScopes) ||
        entry.requiredScopes.length === 0 ||
        entry.requiredScopes.some(scope => typeof scope !== 'string')
      ) {
        fail(pkg, `requiredScopes of "${name}" must be a non-empty array of scope values`);
      }
      if (path.split('/').some(segment => segment === '.' || segment === '..')) {
        fail(pkg, `path ${JSON.stringify(path)} of "${name}" cannot contain a "." or ".." segment`);
      }
      for (const scope of entry.requiredScopes) {
        if (!declaredScopes.has(scope)) {
          fail(pkg, `requiredScopes of "${name}" names "${scope}", which no overlay declares in apiKeyScopes`);
        }
      }
      const row = {
        name,
        title: readText(pkg, `title of "${name}"`, entry.title),
        description: readText(pkg, `description of "${name}"`, entry.description),
        method: entry.method,
        path,
        requiredScopes: [...new Set(entry.requiredScopes)],
      };
      if (entry.requiredEntitlement !== undefined) {
        if (typeof entry.requiredEntitlement !== 'string' || !GRANT_KEY_RE.test(entry.requiredEntitlement)) {
          fail(pkg, `requiredEntitlement of "${name}" must be lowercase and match ${GRANT_KEY_RE}`);
        }
        row.requiredEntitlement = entry.requiredEntitlement;
      } else {
        const inherited = new Set(row.requiredScopes.map(scope => declaredScopes.get(scope)));
        if (inherited.size > 1) {
          fail(pkg, `"${name}" requires scopes with different entitlements; declare requiredEntitlement on the entry`);
        }
        const [only] = inherited;
        if (only !== undefined) row.requiredEntitlement = only;
      }
      if (!Array.isArray(entry.params) || entry.params.length > MCP_PARAMS_MAX) {
        fail(pkg, `params of "${name}" must be an array of at most ${MCP_PARAMS_MAX} entries`);
      }
      const paramNames = new Set();
      row.params = entry.params.map(param => {
        if (!isPlainObject(param)) fail(pkg, `params of "${name}" must be objects, got ${JSON.stringify(param)}`);
        for (const field of Object.keys(param)) {
          if (!MCP_PARAM_FIELDS.includes(field)) fail(pkg, `unknown param field ${JSON.stringify(field)} in "${name}"`);
        }
        if (typeof param.name !== 'string' || !MCP_PARAM_NAME_RE.test(param.name)) {
          fail(pkg, `param name ${JSON.stringify(param.name)} of "${name}" must match ${MCP_PARAM_NAME_RE}`);
        }
        if (paramNames.has(param.name)) fail(pkg, `param "${param.name}" of "${name}" is declared twice`);
        paramNames.add(param.name);
        const where = `param "${param.name}" of "${name}"`;
        if (!MCP_PARAM_TYPES.includes(param.type))
          fail(pkg, `type of ${where} must be one of ${MCP_PARAM_TYPES.join(', ')}`);
        if (!MCP_PARAM_LOCATIONS.includes(param.in))
          fail(pkg, `"in" of ${where} must be one of ${MCP_PARAM_LOCATIONS.join(', ')}`);
        if (typeof param.required !== 'boolean') fail(pkg, `required of ${where} must be a boolean`);
        if (param.in === 'path' && !param.required) fail(pkg, `${where} is in the path, so it must be required`);
        if (param.type === 'object' && param.in !== 'body')
          fail(pkg, `${where} is an object, so it must be in the body`);
        if (param.in === 'body' && entry.method === 'GET') fail(pkg, `${where} cannot be in the body of a GET`);
        const out = {
          name: param.name,
          type: param.type,
          description: readText(pkg, `description of ${where}`, param.description),
          required: param.required,
          in: param.in,
        };
        if (param.enum !== undefined) {
          if (param.type !== 'enum') fail(pkg, `${where} has enum values but its type is "${param.type}"`);
        }
        if (param.type === 'enum') {
          if (
            !Array.isArray(param.enum) ||
            param.enum.length === 0 ||
            param.enum.some(value => typeof value !== 'string' || value.length === 0 || value.length > 100)
          ) {
            fail(pkg, `${where} needs a non-empty enum array of strings`);
          }
          out.enum = [...param.enum];
        }
        return out;
      });
      const placeholders = [...path.matchAll(/\{([^}]*)\}/g)].map(match => match[1]);
      for (const placeholder of placeholders) {
        if (placeholders.indexOf(placeholder) !== placeholders.lastIndexOf(placeholder)) {
          fail(pkg, `path of "${name}" repeats {${placeholder}}; each placeholder may appear once`);
        }
        const match = row.params.find(param => param.name === placeholder && param.in === 'path');
        if (!match)
          fail(pkg, `path of "${name}" has {${placeholder}} but no param with in "path" named "${placeholder}"`);
      }
      for (const param of row.params) {
        if (param.in === 'path' && !placeholders.includes(param.name)) {
          fail(pkg, `param "${param.name}" of "${name}" is in the path but the path has no {${param.name}}`);
        }
      }
      tools.set(name, { row, from: pkg.name });
    }
  }
  if (tools.size > MCP_TOOLS_MAX) {
    throw new Error(`[codegen] mcpTools declares ${tools.size} tools; the limit is ${MCP_TOOLS_MAX}`);
  }

  const rows = [...tools.values()].map(({ row }) => row);
  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumMcpTools: readonly PremiumMcpTool[] = ${JSON.stringify(rows, null, 2)};\n`
  );
}

// --- Generate localStorage key prefixes ---

// Overlays own localStorage keys core cannot name without naming their surface, so
// they declare the PREFIXES instead (b4mContributions.localStorageKeyPrefixes) and
// clearClientCaches sweeps them on every identity change. Unlike the other
// contributions this one is pure data lifted out of package.json: nothing here
// imports overlay code, which is what lets the sweep run in a tab that never loaded
// the overlay's routes - and why it needs no node_modules link.
function generateLocalStorageKeyPrefixes(packages) {
  const outPath = join(GENERATED_DIR, 'premiumLocalStorageKeys.generated.ts');
  const typeImport = `import type { PremiumLocalStorageKeyPrefixes } from '../premiumContract';`;

  const prefixes = [];
  for (const pkg of packages) {
    const declared = pkg.contributions.localStorageKeyPrefixes;
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) {
      throw new Error(
        `[codegen] invalid localStorageKeyPrefixes from package "${pkg.name}": ` +
          `expected an array of key prefixes, got ${JSON.stringify(declared)}`
      );
    }
    for (const prefix of declared) {
      assertLocalStorageKeyPrefix(prefix, pkg.name);
      if (!prefixes.includes(prefix)) prefixes.push(prefix);
    }
  }

  const entries = prefixes.map(prefix => `  '${prefix}'`).join(',\n');
  const body = prefixes.length === 0 ? '[]' : `[\n${entries},\n]`;

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumLocalStorageKeyPrefixes: PremiumLocalStorageKeyPrefixes = ${body};\n`
  );
}

// --- Generate API route stubs ---

// Resolve a validated bare specifier (e.g. '@bike4mind/premium-example/api/webhooks/hook')
// declared by `pkg` back to the real source file on disk, via that package's own
// `exports` map in its package.json - so we can inspect the source without executing it.
// Returns null (never throws) for any shape this doesn't confidently recognize;
// callers treat null as "no config to re-export", which is the pre-existing behavior.
// Resolve a validated bare specifier to the path its package.json DECLARES for it,
// without requiring that path to exist on disk yet.
//
// That distinction is load-bearing during the Docker image build. Dockerfile.chatcompletion
// copies `**/package.json` and apps/client/scripts, runs `pnpm install` (whose postinstall
// runs THIS script), and only then does `COPY . .` bring in the sources. So at codegen time
// inside the image every overlay's package.json is present but none of its .ts source is.
// A generator that only needs to WRITE a path must therefore not probe the filesystem;
// one that needs to READ the source (extractConfigLiteral) legitimately must.
//
// Returns null (never throws) for any shape this doesn't confidently recognize.
function resolveExportToDeclaredPath(pkg, exportFrom) {
  let subpath;
  if (exportFrom === pkg.name) subpath = '.';
  else if (exportFrom.startsWith(`${pkg.name}/`)) subpath = `.${exportFrom.slice(pkg.name.length)}`;
  else return null; // exportFrom names a different package - not resolvable from here.

  const pkgJsonPath = join(PREMIUM_DIR, pkg.dir, 'package.json');
  let pkgJson;
  try {
    pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  } catch {
    return null;
  }
  const target = declaredExportTarget(pkgJson, subpath);
  if (target === undefined) return null; // no exports entry for this subpath - nothing to resolve.
  if (typeof target !== 'string') {
    // An exports entry exists at this key but no condition in it names a source path - warn
    // rather than silently returning null, matching extractConfigLiteral's posture: callers that
    // read the source drop its `config` export, and the relative-import generators throw.
    console.warn(
      `[codegen] WARNING: ${pkg.name}'s package.json exports["${subpath}"] has no plain-string ` +
        `path under import/default/require (got ${JSON.stringify(target)}) - can't resolve it to a ` +
        `declared source file.`
    );
    return null;
  }

  // Containment guard, mirroring the ones below for generatedPath (:293, :349):
  // `target` comes from the overlay's own package.json, which is already fully
  // trusted (its .ts source is compiled directly into the app elsewhere), but stay
  // consistent with this file's own defense-in-depth convention regardless of that.
  const pkgRoot = resolve(join(PREMIUM_DIR, pkg.dir));
  const resolved = resolve(join(PREMIUM_DIR, pkg.dir, target));
  if (resolved !== pkgRoot && !resolved.startsWith(pkgRoot + sep)) return null;

  return resolved;
}

// The path `pkgJson` declares for `subpath`, mirroring Node's exports resolution for the shapes
// overlays use: a string `exports` (the "." entry), an exact key, a single-`*` pattern key, and a
// conditional object or array, preferring import/default/require ("types" names a .d.ts, never
// source). Falls back to `main` for "." when there is no `exports` field. Returns the raw entry
// when it is present but has no usable string, and undefined when nothing is declared.
function declaredExportTarget(pkgJson, subpath) {
  const exportsField = pkgJson.exports;
  if (exportsField === undefined) return subpath === '.' && typeof pkgJson.main === 'string' ? pkgJson.main : undefined;
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return subpath === '.' ? pickExportCondition(exportsField) : undefined;
  }
  if (typeof exportsField !== 'object' || exportsField === null) return undefined;
  // A conditional object at the top level ({ import, default }) stands for the "." entry alone.
  if (!Object.keys(exportsField).some(key => key.startsWith('.'))) {
    return subpath === '.' ? pickExportCondition(exportsField) : undefined;
  }
  if (Object.hasOwn(exportsField, subpath)) return pickExportCondition(exportsField[subpath]);
  // Node picks the pattern with the longest prefix before its `*`.
  let best;
  for (const [key, value] of Object.entries(exportsField)) {
    const star = key.indexOf('*');
    if (star === -1 || key.indexOf('*', star + 1) !== -1) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (subpath.length < prefix.length + suffix.length) continue;
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    if (best && best.prefix.length >= prefix.length) continue;
    best = { prefix, value, match: subpath.slice(prefix.length, subpath.length - suffix.length) };
  }
  if (!best) return undefined;
  const picked = pickExportCondition(best.value);
  return typeof picked === 'string' ? picked.replaceAll('*', best.match) : picked;
}

function pickExportCondition(entry) {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const picked = pickExportCondition(item);
      if (typeof picked === 'string') return picked;
    }
    return entry;
  }
  if (typeof entry === 'object' && entry !== null) {
    for (const condition of ['import', 'default', 'require']) {
      if (!Object.hasOwn(entry, condition)) continue;
      const picked = pickExportCondition(entry[condition]);
      if (typeof picked === 'string') return picked;
    }
  }
  return entry;
}

// As above, but additionally requires the source file to be present, because every
// caller of this one goes on to READ it. Unchanged behaviour for those callers.
function resolveExportFromToSourceFile(pkg, exportFrom) {
  const resolved = resolveExportToDeclaredPath(pkg, exportFrom);
  return resolved !== null && existsSync(resolved) ? resolved : null;
}

// The overlay's declared export of `exportFrom`, as an import specifier relative to `outPath`'s dir.
// For glue generated outside apps/client, where pnpm links no overlay, so a bare specifier fails to
// resolve; same declared-path reasoning as generateMigrations(). Throws when the export can't be
// resolved, because silently dropping the import would un-wire the overlay.
function relativeOverlayImport(pkg, exportFrom, field, outPath) {
  const sourceFile = resolveExportToDeclaredPath(pkg, exportFrom);
  if (!sourceFile) {
    throw new Error(
      `[codegen] cannot resolve ${field} ${JSON.stringify(exportFrom)} from package "${pkg.name}" ` +
        `to a declared path - its package.json "exports" map declares no source path for that ` +
        `subpath. A bare specifier can't be used from ${relative(REPO_ROOT, dirname(outPath))}.`
    );
  }
  let rel = relative(dirname(outPath), sourceFile)
    .split(sep)
    .join('/')
    .replace(/\.tsx?$/, '');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

// Next.js's Pages Router requires `export const config = {...}` to be a literal,
// statically-analyzable object declared DIRECTLY in the route file - a bare
// `export { config } from 'source'` re-export is not reliably picked up by Next's
// build-time page-config analyzer. Dropping `config` silently re-enables Next's
// default body parser, which then consumes a raw-body handler's request stream
// before the handler's own manual read ever runs (verified live: a correctly-signed
// webhook POST to a route missing this hung forever instead of getting a response).
// So instead of re-exporting `config` across a module boundary, copy its literal
// text into the generated glue file so Next analyzes it directly, in-file.
//
// The literal-extraction regex requires the closing `}` to be immediately followed
// by `;` (no space) - true for this repo's own Prettier-formatted source today, but
// a differently-formatted config would silently fail to extract and fall back to no
// config export at all, i.e. reintroducing the exact hang this function exists to
// prevent. Warn loudly in that case instead of failing silently.
function extractConfigLiteral(sourceFilePath) {
  if (!sourceFilePath) return null;
  let content;
  try {
    content = readFileSync(sourceFilePath, 'utf8');
  } catch {
    return null;
  }
  // Anchored to line start (with leading whitespace allowed) so a config-shaped literal
  // sitting inside a comment or string above the real declaration can't win the match -
  // otherwise `.match()` would still succeed there, skipping the fallback warning below
  // while emitting whatever that comment/string literal happened to contain. Tolerates an
  // optional type annotation (`config: PageConfig =`) between the name and `=` - without
  // it, an annotated declaration matches neither this regex nor the fallback trigger below,
  // silently emitting no config export with no warning (no route currently uses this form,
  // but nothing stops one from starting to).
  const match = content.match(/^\s*export\s+const\s+config(?::\s*[A-Za-z_][A-Za-z0-9_.]*)?\s*=\s*(\{[\s\S]*?\});/m);
  if (match) return match[1];
  if (/export\s+const\s+config(?::\s*[A-Za-z_][A-Za-z0-9_.]*)?\s*=/.test(content)) {
    console.warn(
      `[codegen] WARNING: ${sourceFilePath} declares "export const config" but its literal object ` +
        `could not be extracted (unexpected formatting) - the generated stub will be missing this ` +
        `config, which can silently reintroduce a bodyParser-related hang.`
    );
  }
  return null;
}

function generateApiStubs(packages) {
  // Wipe all previously-generated stubs so removing a package removes its stubs.
  // Pattern: pages/api/premium-* dirs (all premium API dirs are namespaced premium-*).
  const pagesApiDir = join(CLIENT_ROOT, 'pages/api');
  if (existsSync(pagesApiDir)) {
    for (const entry of readdirSync(pagesApiDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('premium-')) {
        rmSync(join(pagesApiDir, entry.name), { recursive: true, force: true });
        console.log(`  removed ${`pages/api/${entry.name}`}`);
      }
    }
  }

  // No packages -> zero stubs (the "absent" form for API routes).
  const pagesApiRoot = resolve(pagesApiDir);
  const written = [];
  for (const pkg of packages) {
    if (!pkg.contributions.apiRouteStubs) continue;
    for (const stub of pkg.contributions.apiRouteStubs) {
      const { generatedPath, exportFrom } = stub;

      // Containment guard. The wipe loop above only removes *directories* named
      // `premium-*` directly under pages/api, and .gitignore only matches
      // `pages/api/premium-*/`. So every generated stub MUST live inside such a
      // directory, or it escapes both the wipe (orphaned on package removal)
      // and the ignore (accidentally committable). A bare prefix check is NOT
      // enough: it passes `..` segments too (e.g. "pages/api/premium-x/../../evil.ts"
      // resolves outside the client root). Resolve first, then assert:
      //   (1) the resolved path stays strictly inside pages/api, and
      //   (2) its first segment under pages/api is a `premium-*` DIRECTORY
      //       (i.e. there is a further path segment - not a bare file).
      const outPath = resolve(join(CLIENT_ROOT, generatedPath));
      const rel = outPath.startsWith(pagesApiRoot + sep) ? outPath.slice(pagesApiRoot.length + 1) : null;
      const firstSeg = rel?.split(sep)[0] ?? '';
      if (!rel || !firstSeg.startsWith('premium-') || !rel.includes(sep)) {
        throw new Error(
          `[codegen] unsafe generatedPath from package "${pkg.name}": ` +
            `${JSON.stringify(generatedPath)} must resolve inside a ` +
            `pages/api/premium-*/ directory`
        );
      }

      // exportFrom is interpolated raw into `export { default } from '<spec>'`.
      assertModuleSpecifier(exportFrom, pkg.name, 'apiRouteStubs.exportFrom');

      // If the source route exports a Next.js page `config` (e.g. { api: { bodyParser:
      // false } } for a raw-body webhook handler), copy its literal text in - see
      // extractConfigLiteral's comment for why this can't just be re-exported.
      const configLiteral = extractConfigLiteral(resolveExportFromToSourceFile(pkg, exportFrom));
      const configExport = configLiteral ? `export const config = ${configLiteral};\n` : '';

      writeFile(
        outPath,
        `${GENERATED_BANNER}// Source: ${pkg.name} via b4mContributions.apiRouteStubs\nexport { default } from '${exportFrom}';\n${configExport}`
      );
      written.push(rel.split(sep).join('/').replace(/\.ts$/, ''));
    }
  }
  return written;
}

// The hosted MCP transport dispatches an operation in-process by importing its route, but a
// committed import of a stub above breaks every build without the overlay. This map is the one
// place those imports live: keyed by served path in OPERATIONS form (`/api/x/{id}`), `{}` when
// nothing is linked. Read by apps/client/server/mcp/hosted/operationHandlers.ts.
// Must run after generateServerHandlerStubs, which wipes server/premium-generated/.
function generateApiRouteLoaders(stubs) {
  const outPath = join(CLIENT_ROOT, 'server/premium-generated/premiumApiRouteLoaders.generated.ts');
  const entries = stubs.map(rel => {
    const servedPath = `/api/${rel.replace(/(^|\/)index$/, '')}`.replace(/\/$/, '').replace(/\[(\w+)\]/g, '{$1}');
    return `  ${JSON.stringify(servedPath)}: () => import('@pages/api/${rel}'),\n`;
  });
  writeFile(
    outPath,
    `${GENERATED_BANNER}\nimport type { RouteLoader } from '@server/mcp/hosted/operationHandlers';\n\n` +
      `export const premiumApiRouteLoaders: Readonly<Record<string, RouteLoader>> = {${entries.length ? `\n${entries.join('')}` : ''}};\n`
  );
}

// --- Generate server handler stubs ---

// SST Lambda handlers (crons, queue handlers) for premium products live in the
// premium package, but SST references them by a stable apps/client path. These
// stubs re-export the package handlers into server/premium-generated/ so the
// path is stable AND the fork (no premium package) simply omits them - a
// committed static import of an absent package would be a fatal typecheck error.
function generateServerHandlerStubs(packages) {
  const serverGeneratedDir = join(CLIENT_ROOT, 'server/premium-generated');
  const serverGeneratedRoot = resolve(serverGeneratedDir);

  // Wipe previously-generated stubs so removing a package removes its stubs.
  // The whole dir is generated (namespaced like app/premium-generated/), so a
  // clean rm is safe and mirrors the API-stub wipe.
  if (existsSync(serverGeneratedDir)) {
    rmSync(serverGeneratedDir, { recursive: true, force: true });
    console.log(`  removed ${'server/premium-generated'}`);
  }

  // No packages -> zero stubs (the "absent" form).
  for (const pkg of packages) {
    if (!pkg.contributions.serverHandlerStubs) continue;
    for (const stub of pkg.contributions.serverHandlerStubs) {
      const { generatedPath, exportFrom } = stub;

      // Containment guard: the resolved path must stay strictly inside
      // server/premium-generated/ so the wipe above fully governs it and no
      // `..` segment can escape into real source dirs.
      const outPath = resolve(join(CLIENT_ROOT, generatedPath));
      if (outPath !== serverGeneratedRoot && !outPath.startsWith(serverGeneratedRoot + sep)) {
        throw new Error(
          `[codegen] unsafe generatedPath from package "${pkg.name}": ` +
            `${JSON.stringify(generatedPath)} must resolve inside server/premium-generated/`
        );
      }

      // exportFrom is interpolated raw into `export * from '<spec>'`. `export *`
      // forwards all named exports (handler, dispatch, ...) that SST references.
      assertModuleSpecifier(exportFrom, pkg.name, 'serverHandlerStubs.exportFrom');

      // Cron and queue Lambdas do not go through baseApi, so each stub registers the contributed
      // admin settings itself before the handler module reads one.
      let registerSpec = relative(dirname(outPath), ADMIN_SETTINGS_REGISTER_MODULE).split(sep).join('/');
      if (!registerSpec.startsWith('.')) registerSpec = `./${registerSpec}`;
      writeFile(
        outPath,
        `${GENERATED_BANNER}// Source: ${pkg.name} via b4mContributions.serverHandlerStubs\nimport '${registerSpec}';\nexport * from '${exportFrom}';\n`
      );
    }
  }
}

// --- Generate LLM tool contributions ---

// Premium packages can contribute LLM tool implementations (b4mContributions.
// llmToolsExport pointing at a module exporting `llmTools: Record<string,
// ToolDefinition>`). Unlike API/handler stubs, chat entrypoints STATICALLY
// import this file and pass the map to ChatCompletionProcess as
// `externalTools`, so it must exist in BOTH forms (same annotate-both-forms
// rule as routes/nav): present -> aggregated spread of each package's map;
// absent -> empty object typed with the core-owned ToolDefinition contract.
function generateLlmTools(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumLlmTools.generated.ts');
  const typeImport = `import type { ToolDefinition } from '@bike4mind/services/llm/tools';`;

  const contributors = packages.filter(p => p.contributions.llmToolsExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumLlmTools: Record<string, ToolDefinition> = {};\n`
    );
    return;
  }

  contributors.forEach(p => assertModuleSpecifier(p.contributions.llmToolsExport, p.name, 'llmToolsExport'));

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions.llmToolsExport, 'llmToolsExport', outPath);
      return `import { llmTools as tools${i} } from '${spec}';`;
    })
    .join('\n');

  const spreads = contributors.map((_, i) => `  ...tools${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumLlmTools: Record<string, ToolDefinition> = {\n${spreads}\n};\n`
  );
}

function generateSystemPrompts(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumSystemPrompts.generated.ts');
  const typeImport = `import type { DefaultSystemPrompt } from '../utils/systemPrompts/defaults';`;

  const contributors = packages.filter(p => p.contributions.systemPromptsExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumSystemPrompts: DefaultSystemPrompt[] = [];\n`
    );
    return;
  }

  contributors.forEach(p => assertModuleSpecifier(p.contributions.systemPromptsExport, p.name, 'systemPromptsExport'));

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions.systemPromptsExport, 'systemPromptsExport', outPath);
      return `import { systemPrompts as prompts${i} } from '${spec}';`;
    })
    .join('\n');

  const spreads = contributors.map((_, i) => `  ...prompts${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumSystemPrompts: DefaultSystemPrompt[] = [\n${spreads}\n];\n`
  );
}

// Premium packages can contribute admin pages and workspace views to the navigate_view registry
// (b4mContributions.navigableViewsExport -> a module exporting `navigableViews: NavigableView[]`).
// server-utils' navigation/registerContributedViews.ts imports this file for its side effect, so it
// must exist in BOTH forms; the registry validates every entry when it registers. The SPA must not
// import it (navigationIntentSurface.repo.test.ts guards that).
function generateNavigableViews(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumNavigableViews.generated.ts');
  const typeImport = `import type { NavigableView } from '@bike4mind/common';`;

  const contributors = packages.filter(p => p.contributions.navigableViewsExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumNavigableViews: NavigableView[] = [];\n`
    );
    return;
  }

  contributors.forEach(p =>
    assertModuleSpecifier(p.contributions.navigableViewsExport, p.name, 'navigableViewsExport')
  );

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions.navigableViewsExport, 'navigableViewsExport', outPath);
      return `import { navigableViews as views${i} } from '${spec}';`;
    })
    .join('\n');

  const items = contributors.map((_, i) => `  ...views${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumNavigableViews: NavigableView[] = [\n${items}\n];\n`
  );
}

// Premium packages can run their own grant after a partner signup rule matches
// (b4mContributions.partnerSignupHooksExport -> a module exporting `partnerSignupHooks:
// PartnerSignupHook[]`). server/entitlements/signupDomainGrant.ts statically imports this
// file, so like the LLM tools it must exist in BOTH forms.
function generatePartnerSignupHooks(packages) {
  const outPath = join(CLIENT_ROOT, 'server/premium-generated/premiumPartnerSignupHooks.generated.ts');
  const typeImport = `import type { PartnerSignupHook } from '@server/entitlements/partnerSignupHooks';`;

  const contributors = packages.filter(p => p.contributions.partnerSignupHooksExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumPartnerSignupHooks: PartnerSignupHook[] = [];\n`
    );
    return;
  }

  contributors.forEach(p =>
    assertModuleSpecifier(p.contributions.partnerSignupHooksExport, p.name, 'partnerSignupHooksExport')
  );

  const imports = contributors
    .map((p, i) => `import { partnerSignupHooks as hooks${i} } from '${p.contributions.partnerSignupHooksExport}';`)
    .join('\n');

  const spreads = contributors.map((_, i) => `  ...hooks${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumPartnerSignupHooks: PartnerSignupHook[] = [\n${spreads}\n];\n`
  );
}

const MODEL_SOURCE_RE = /\.(?:ts|tsx|mts|cts)$/;
const MODEL_SOURCE_SKIP = /(?:\.test\.|\.spec\.|\.d\.ts$)/;
const MODEL_SOURCE_SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', '__test__']);
const MONGOOSE_NAMED_IMPORT_RE = /\bimport\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]mongoose['"]/g;
const MODEL_NAME_LITERAL_RE = /^\s*(['"`])([A-Za-z_$][\w$]*)\1/;
const MODEL_NAME_IDENTIFIER_RE = /^\s*([A-Za-z_$][\w$]*)\s*[,)]/;

// Same-length copy of `source` with comments and string contents blanked, so a match in it is real
// code; the argument is then read from the original source at the same offset.
// ponytail: no regex-literal or `${}` handling, a template literal is blanked whole.
function blankCommentsAndStrings(source) {
  let out = '';
  for (let i = 0; i < source.length;) {
    const c = source[i];
    let end;
    if (source.startsWith('//', i)) {
      end = source.indexOf('\n', i);
    } else if (source.startsWith('/*', i)) {
      end = source.indexOf('*/', i + 2);
      if (end !== -1) end += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      end = i + 1;
      while (end < source.length && source[end] !== c) end += source[end] === '\\' ? 2 : 1;
      end += 1;
    } else {
      out += c;
      i += 1;
      continue;
    }
    if (end === -1 || end > source.length) end = source.length;
    out += source.slice(i, end).replace(/[^\n]/g, ' ');
    i = end;
  }
  return out;
}

// Matches `mongoose.model(`, plus a bare `model(` (or its alias) only in a file that imports it from
// mongoose, so another library's `.model(` or a local `model()` helper is not read as a registration.
// ponytail: a `connection.model(` registration is not read; no overlay uses one, add it here if one does.
function modelCallPattern(source) {
  const local = [...source.matchAll(MONGOOSE_NAMED_IMPORT_RE)].flatMap(([, specifiers]) =>
    specifiers
      .split(',')
      .map(s => s.trim().match(/^model(?:\s+as\s+([\w$]+))?$/))
      .filter(Boolean)
      .map(m => m[1] ?? 'model')
  );
  const callees = ['\\bmongoose\\s*\\.\\s*model', ...local.map(name => `(?<![.\\w$])${name.replace(/\$/g, '\\$')}`)];
  return new RegExp(`(?:${callees.join('|')})\\s*(?:<[^()]*?>)?\\s*\\(`, 'g');
}

// Model names an overlay's src/ registers with mongoose `model('Name', ...)`, or `model(NAME, ...)`
// where the same file has `const NAME = 'Name'`. Read from disk rather than imported, so a process that
// never loads the overlay's models still knows about them. A name it cannot read is logged, not guessed.
function declaredModelNames(pkg) {
  const names = new Set();
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !MODEL_SOURCE_SKIP_DIRS.has(entry.name)) walk(path);
      } else if (entry.isFile() && MODEL_SOURCE_RE.test(entry.name) && !MODEL_SOURCE_SKIP.test(entry.name)) {
        const source = readFileSync(path, 'utf8');
        const code = blankCommentsAndStrings(source);
        const literalAt = offset => source.slice(offset).match(MODEL_NAME_LITERAL_RE)?.[2];
        for (const call of code.matchAll(modelCallPattern(source))) {
          const argAt = call.index + call[0].length;
          const identifier = source.slice(argAt).match(MODEL_NAME_IDENTIFIER_RE)?.[1];
          const constant = identifier && code.match(new RegExp(`\\bconst ${identifier}\\s*=`));
          const name = literalAt(argAt) ?? (constant ? literalAt(constant.index + constant[0].length) : undefined);
          if (name) names.add(name);
          else
            console.warn(
              `[codegen] ${pkg.name}: cannot read the model name passed to mongoose.model() in ${relative(PREMIUM_DIR, path)}; ` +
                'it is left out of premiumDeclaredModelNames. Use a string literal or a same-file const.'
            );
        }
      }
    }
  };
  const srcDir = join(PREMIUM_DIR, pkg.dir, 'src');
  if (existsSync(srcDir)) walk(srcDir);
  return names;
}

// Premium packages can classify their own models for data-subject erasure and export
// (b4mContributions.dataSubjectRegistryExport -> a module whose import registers the package's
// mongoose models and which exports `dataSubjectRegistry: ContributedDataHolderRegistry`), and name
// per-user storage folders for the same (b4mContributions.dataSubjectStoragePrefixesExport -> a module
// exporting `dataSubjectStoragePrefixes: readonly ContributedStoragePrefix[]`; it may be the same module).
// packages/server-utils/src/dataSubject/registry/index.ts and dataSubject/storagePrefixes.ts statically import
// this file, so it must exist in BOTH forms.
// One entry per package, not a spread, so the registry merge sees a model two packages both claim.
function generateDataSubjectRegistry(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumDataSubjectRegistry.generated.ts');
  const typeImport = `import type { ContributedDataHolderRegistry, ContributedStoragePrefix } from '../dataSubject/types';`;

  const modelNames = [...new Set(packages.flatMap(p => [...declaredModelNames(p)]))].sort();
  const modelNamesDeclaration = `export const premiumDeclaredModelNames: readonly string[] = ${JSON.stringify(modelNames)};\n`;

  const imports = [];
  const declare = (key, exportName, alias, declaration) => {
    const contributors = packages.filter(p => p.contributions[key]);
    contributors.forEach(p => assertModuleSpecifier(p.contributions[key], p.name, key));
    contributors.forEach((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions[key], key, outPath);
      imports.push(`import { ${exportName} as ${alias}${i} } from '${spec}';`);
    });
    if (contributors.length === 0) return `${declaration} = [];\n`;
    return `${declaration} = [\n${contributors.map((_, i) => `  ${alias}${i}`).join(',\n')}\n];\n`;
  };
  const registries = declare(
    'dataSubjectRegistryExport',
    'dataSubjectRegistry',
    'registry',
    'export const premiumDataSubjectRegistries: readonly ContributedDataHolderRegistry[]'
  );
  const prefixes = declare(
    'dataSubjectStoragePrefixesExport',
    'dataSubjectStoragePrefixes',
    'prefixes',
    'export const premiumDataSubjectStoragePrefixes: readonly (readonly ContributedStoragePrefix[])[]'
  );

  const importBlock = imports.length ? `\n${imports.join('\n')}` : '';
  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}${importBlock}\n\n${registries}\n${prefixes}\n${modelNamesDeclaration}`
  );
}

// model(name, schema) bare or on any receiver (mongoose, a connection), with optional generics and a literal or
// identifier name. A one-argument call only looks a model up, so it does not count.
const MODEL_CALL = /(?<![\w$])model\s*(?:<[^()]*?>)?\s*\(\s*(?:(['"`])[^'"`]*\1|[A-Za-z_$][\w$.]*)\s*,/;
const MONGOOSE_FILE = /\bmongoose\b|\bSchema\b|\bconnection\b/;
const SOURCE_FILE = /\.(?:[cm]?[jt]s|tsx)$/;
const NOT_SHIPPED = /(?:\.d\.[cm]?ts|\.(?:test|spec)\.[^/]*)$/;
const SKIPPED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.turbo',
  '__tests__',
  '__test__',
  'test',
  'tests',
  '__mocks__',
  '__fixtures__',
  'fixtures',
]);
// Block and line comments; the [^:] keeps a URL's // inside a string.
const COMMENTS = /\/\*[\s\S]*?\*\/|(^|[^:])\/\/.*$/gm;

function registersMongooseModels(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name) && registersMongooseModels(path)) return true;
      continue;
    }
    if (!entry.isFile() || !SOURCE_FILE.test(entry.name) || NOT_SHIPPED.test(entry.name)) continue;
    const source = readFileSync(path, 'utf8').replace(COMMENTS, '$1');
    if (MODEL_CALL.test(source) && MONGOOSE_FILE.test(source)) return true;
  }
  return false;
}

// The DatabaseMigrator (apps/workers/src/database/manageDatabase.ts) builds collections and indexes, and data-subject
// export and erasure classify models, only for the models the data-subject registry imports.
function findModelsOutsideRegistry(packages) {
  return packages.filter(
    p => !p.contributions?.dataSubjectRegistryExport && registersMongooseModels(join(PREMIUM_DIR, p.dir))
  );
}

// Premium packages can contribute agent-executor extensions (b4mContributions.agentExtensionsExport
// -> a module exporting `agentExtensions: AgentExtensionContribution`): a per-surface orchestration
// profile and tool-map guards. The workers' executor registry imports this file statically, so like
// the LLM tools it must exist in BOTH forms.
function generateAgentExtensions(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumAgentExtensions.generated.ts');
  const typeImport = `import type { AgentExtensionContribution } from '@bike4mind/agents';`;

  const contributors = packages.filter(p => p.contributions.agentExtensionsExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumAgentExtensions: AgentExtensionContribution[] = [];\n`
    );
    return;
  }

  contributors.forEach(p =>
    assertModuleSpecifier(p.contributions.agentExtensionsExport, p.name, 'agentExtensionsExport')
  );

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions.agentExtensionsExport, 'agentExtensionsExport', outPath);
      return `import { agentExtensions as extensions${i} } from '${spec}';`;
    })
    .join('\n');

  const items = contributors.map((_, i) => `  extensions${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumAgentExtensions: AgentExtensionContribution[] = [\n${items}\n];\n`
  );
}

// Premium packages can contribute tool side-effect classifications
// (b4mContributions.toolSideEffectsExport -> a module exporting `toolSideEffects:
// Record<string, 'none' | 'local' | 'external'>`). server-utils' lib/toolSideEffects/
// registerContributedToolSideEffects.ts imports this file; with no contributor it is an empty map.
function generateToolSideEffects(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumToolSideEffects.generated.ts');
  const typeImport = `import type { ToolSideEffects } from '@bike4mind/common';`;
  const decl = 'export const premiumToolSideEffects: readonly Readonly<Record<string, ToolSideEffects>>[]';

  const contributors = packages.filter(p => p.contributions.toolSideEffectsExport);

  if (contributors.length === 0) {
    writeFile(outPath, `${GENERATED_BANNER}\n${typeImport}\n\n${decl} = [];\n`);
    return;
  }

  contributors.forEach(p =>
    assertModuleSpecifier(p.contributions.toolSideEffectsExport, p.name, 'toolSideEffectsExport')
  );

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions.toolSideEffectsExport, 'toolSideEffectsExport', outPath);
      return `import { toolSideEffects as sideEffects${i} } from '${spec}';`;
    })
    .join('\n');

  const items = contributors.map((_, i) => `  sideEffects${i}`).join(',\n');

  writeFile(outPath, `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\n${decl} = [\n${items}\n];\n`);
}

// --- Generate admin setting contributions ---
//
// Premium packages can contribute admin setting definitions (b4mContributions.adminSettingsExport ->
// a module exporting `adminSettings: SettingDefinition<string>[]`, built with core's make*Setting
// factories). server-utils' lib/settings/registerContributedSettings.ts imports this file for its side effect on
// both the server and the client, so it must exist in BOTH forms and stay serializable data. Whatever the
// export module imports reaches the client bundle: no server-only imports, and no secret defaults.
const ADMIN_SETTINGS_REGISTER_MODULE = join(
  REPO_ROOT,
  'packages/server-utils/src/lib/settings/registerContributedSettings'
);

function generateAdminSettings(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumAdminSettings.generated.ts');
  const typeImport = `import type { SettingDefinition } from '@bike4mind/common';`;

  const contributors = packages.filter(p => p.contributions.adminSettingsExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumAdminSettings: SettingDefinition<string>[] = [];\n`
    );
    return;
  }

  contributors.forEach(p => assertModuleSpecifier(p.contributions.adminSettingsExport, p.name, 'adminSettingsExport'));

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions.adminSettingsExport, 'adminSettingsExport', outPath);
      return `import { adminSettings as settings${i} } from '${spec}';`;
    })
    .join('\n');

  const items = contributors.map((_, i) => `  ...settings${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumAdminSettings: SettingDefinition<string>[] = [\n${items}\n];\n`
  );
}

// --- Generate tutorial owner contributions ---
//
// A premium package that owns tutorials contributes b4mContributions.tutorialOwnersExport -> a module exporting
// `tutorialOwners: TutorialOwner[]` ({ owner, label, adminBase, adminHref }). It carries no tutorial content: core
// serves the list to full admins only. The entries are data inside the overlay module, so the generated file
// validates them with assertTutorialOwners when it loads.
function generateTutorialOwners(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumTutorialOwners.generated.ts');

  const contributors = packages.filter(p => p.contributions.tutorialOwnersExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\nimport type { TutorialOwner } from '@bike4mind/common';\n\nexport const premiumTutorialOwners: TutorialOwner[] = [];\n`
    );
    return;
  }

  contributors.forEach(p =>
    assertModuleSpecifier(p.contributions.tutorialOwnersExport, p.name, 'tutorialOwnersExport')
  );

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(p, p.contributions.tutorialOwnersExport, 'tutorialOwnersExport', outPath);
      return `import { tutorialOwners as owners${i} } from '${spec}';`;
    })
    .join('\n');

  const items = contributors.map((_, i) => `  ...owners${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\nimport { assertTutorialOwners, type TutorialOwner } from '@bike4mind/common';\n${imports}\n\nexport const premiumTutorialOwners: TutorialOwner[] = assertTutorialOwners([\n${items}\n]);\n`
  );
}

// --- Generate Slack interactive action contributions ---
//
// A premium package can handle Slack interactive action ids (b4mContributions.slackInteractiveActionsExport ->
// a module exporting `slackInteractiveActions: SlackInteractiveActionHandler[]`). Only the Slack interactive API
// route imports the generated file, so it must exist in BOTH forms; it is server-only and never reachable from
// apps/client/app. The registry validates each entry at load, so the file carries no checks of its own.
function generateSlackInteractiveActions(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumSlackInteractiveActions.generated.ts');
  const typeImport = `import type { SlackInteractiveActionHandler } from '../integrations/slack/interactiveActionRegistry';`;

  const contributors = packages.filter(p => p.contributions.slackInteractiveActionsExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumSlackInteractiveActions: readonly SlackInteractiveActionHandler[] = [];\n`
    );
    return;
  }

  contributors.forEach(p =>
    assertModuleSpecifier(p.contributions.slackInteractiveActionsExport, p.name, 'slackInteractiveActionsExport')
  );

  const imports = contributors
    .map((p, i) => {
      const spec = relativeOverlayImport(
        p,
        p.contributions.slackInteractiveActionsExport,
        'slackInteractiveActionsExport',
        outPath
      );
      return `import { slackInteractiveActions as actions${i} } from '${spec}';`;
    })
    .join('\n');

  const items = contributors.map((_, i) => `  ...actions${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumSlackInteractiveActions: readonly SlackInteractiveActionHandler[] = [\n${items}\n];\n`
  );
}

const RESERVED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// Session fields a workspace owns, resolved at read time. Each id must name an open
// workspace or be registered by the same package via workspaceSurfaceIds. Both generated
// forms must exist so builds without overlays never import an absent package.
function generateWorkspaceSessionSettings(packages) {
  const outPath = join(SERVER_UTILS_GENERATED_DIR, 'premiumWorkspaceSessionSettings.generated.ts');
  const typeImport = `import type { WorkspaceSessionSettingsTable } from '@bike4mind/common';`;
  const field = 'workspaceSessionSettingsExport';

  const merged = new Map();
  for (const pkg of packages) {
    const surfaceIds = pkg.contributions.workspaceSurfaceIds === undefined ? [] : pkg.contributions.workspaceSurfaceIds;
    if (
      !Array.isArray(surfaceIds) ||
      !surfaceIds.every(
        id =>
          typeof id === 'string' && WORKSPACE_ID_RE.test(id) && id === id.toLowerCase() && !RESERVED_OBJECT_KEYS.has(id)
      )
    ) {
      throw new Error(
        `[codegen] invalid workspaceSurfaceIds from package "${pkg.name}": ` +
          'expected an array of lowercase workspace ids [a-z0-9_-] with no reserved object keys'
      );
    }
    const registeredIds = [...new Set([...REGISTERED_WORKSPACE_IDS, ...surfaceIds, ...contributedSurfaceIds(pkg)])];
    const declared = pkg.contributions[field];
    if (declared === undefined) continue;
    if (!isPlainObject(declared)) {
      throw new Error(
        `[codegen] invalid ${field} from package "${pkg.name}": ` +
          `expected an object of workspace id -> module specifier, got ${JSON.stringify(declared)}`
      );
    }
    for (const [workspaceId, specifier] of Object.entries(declared)) {
      if (
        !WORKSPACE_ID_RE.test(workspaceId) ||
        workspaceId !== workspaceId.toLowerCase() ||
        RESERVED_OBJECT_KEYS.has(workspaceId)
      ) {
        throw new Error(
          `[codegen] invalid ${field} workspace id from package "${pkg.name}": ` +
            `${JSON.stringify(workspaceId)} must be lowercase [a-z0-9_-], because surface ids are matched exactly`
        );
      }
      if (!registeredIds.includes(workspaceId)) {
        throw new Error(
          `[codegen] invalid ${field} workspace id from package "${pkg.name}": ` +
            `${JSON.stringify(workspaceId)} is not a registered workspace surface id ` +
            `(${registeredIds.join(', ')}); register guarded ids in this package's workspaceSurfaceIds`
        );
      }
      if (merged.has(workspaceId)) {
        throw new Error(
          `[codegen] duplicate ${field} workspace id "${workspaceId}": declared by both ` +
            `"${merged.get(workspaceId).pkg.name}" and "${pkg.name}"`
        );
      }
      assertModuleSpecifier(specifier, pkg.name, field);
      merged.set(workspaceId, { pkg, specifier });
    }
  }

  if (merged.size === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumWorkspaceSessionSettings: WorkspaceSessionSettingsTable = {};\n`
    );
    return;
  }

  const contributions = [...merged];
  const imports = contributions
    .map(([, { pkg, specifier }], i) => {
      const spec = relativeOverlayImport(pkg, specifier, field, outPath);
      return `import { workspaceSessionSettings as settings${i} } from '${spec}';`;
    })
    .join('\n');
  const entries = contributions.map(([workspaceId], i) => `  ${JSON.stringify(workspaceId)}: settings${i},`).join('\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\nimport { defineWorkspaceSessionSettingsTable } from '@bike4mind/common';\n${imports}\n\n` +
      `export const premiumWorkspaceSessionSettings: WorkspaceSessionSettingsTable = defineWorkspaceSessionSettingsTable({\n${entries}\n});\n`
  );
}

// --- Generate premium migrations ---

// Premium overlays contribute DB migrations (b4mContributions.migrationsExport -> a module
// exporting `migrations: MigrationFile[]`). Generated into packages/scripts (NOT apps/client,
// unlike every other glue file here): both consumers of AvailableMigrations - the
// DatabaseMigrator Lambda's MigrationManager and the `pnpm migrate` CLI - live in
// @bike4mind/scripts, which cannot import from apps/client (wrong dependency direction).
//
// RELATIVE import to the overlay source (same as the infra glue below), NOT a bare
// @bike4mind/premium-* specifier. The bare-specifier stubs (llmTools / serverHandlerStubs)
// resolve only because they live under apps/client, where the overlay package is linked into
// the resolution scope. This file lives under packages/scripts, which declares only
// @bike4mind/database - the overlay is NOT resolvable from its node_modules, so a bare
// specifier fails to bundle ("Could not resolve @bike4mind/premium-example/server/migrations"
// when SST esbuild-bundles the DatabaseMigrator Lambda). A relative .ts source import resolves
// by filesystem path regardless of linking, and esbuild/vitest transpile it inline.
function generateMigrations(packages) {
  const outPath = join(REPO_ROOT, 'packages/scripts/migrate/migrations/premium.generated.ts');
  const typeImport = `import type { MigrationFile } from '@bike4mind/database';`;

  const contributors = packages.filter(p => p.contributions.migrationsExport);

  if (contributors.length === 0) {
    writeFile(outPath, `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumMigrations: MigrationFile[] = [];\n`);
    return;
  }

  contributors.forEach(p => assertModuleSpecifier(p.contributions.migrationsExport, p.name, 'migrationsExport'));

  // Resolve each overlay's declared migrationsExport subpath (via its own exports map) to the
  // path that package.json DECLARES, then rewrite it as a relative import from this generated
  // file's dir.
  //
  // Declared path, NOT an on-disk one: this must not require the overlay source to exist yet.
  // Dockerfile.chatcompletion copies `**/package.json` and apps/client/scripts, runs
  // `pnpm install` - whose postinstall runs this script - and only then `COPY . .`. Probing the
  // filesystem here made the image build die with "cannot resolve migrationsExport" the moment
  // an overlay declared one, even though the very same import resolves fine at build time, once
  // the sources are in place. The generated path is identical either way.
  const relSpecs = contributors.map(p => {
    const sourceFile = resolveExportToDeclaredPath(p, p.contributions.migrationsExport);
    if (!sourceFile) {
      throw new Error(
        `[codegen] cannot resolve migrationsExport ${JSON.stringify(p.contributions.migrationsExport)} ` +
          `from package "${p.name}" to a declared path - its package.json "exports" map has no ` +
          `plain-string entry for that subpath. A bare specifier can't be used here - see ` +
          `generateMigrations(). Note this checks only what package.json DECLARES; the source ` +
          `file itself is deliberately not required to exist yet.`
      );
    }
    // Strip the .ts extension and normalise to a forward-slash relative specifier.
    let rel = relative(dirname(outPath), sourceFile).split(sep).join('/').replace(/\.ts$/, '');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return rel;
  });

  const imports = relSpecs.map((spec, i) => `import { migrations as migrations${i} } from '${spec}';`).join('\n');

  const spreads = contributors.map((_, i) => `  ...migrations${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumMigrations: MigrationFile[] = [\n${spreads}\n];\n`
  );
}

// Premium overlays contribute API contracts for the public routes they mount
// (b4mContributions.contractsExport -> a module exporting `contracts: EndpointContract[]`).
// Consumed by b4m-core/common's openapi:generate:deployment, which builds this deployment's
// spec from core CONTRACTS plus these. That package cannot bare-import an overlay, and the
// file is loaded by path from there, so the import is relative - same reasoning and same
// declared-path resolution as generateMigrations() above.
//
// Also resets the deployment spec module to its null form. The real document needs the
// overlay SOURCE (a Docker install layer runs this script before sources are copied), so it
// is written later, by the client prebuild/predev; until then the spec route falls back to
// the committed core spec. Emitted here so the route's import always resolves.
function generateContracts(packages) {
  const outPath = join(CLIENT_ROOT, 'server/premium-generated/premiumContracts.generated.ts');
  // Each contributor's module path, relative to the generated dir. loadDeploymentContracts
  // (b4m-core/common/src/openapi/deployment.ts) must extend the zod each add-on resolves
  // BEFORE importing the list, so it cannot read these off the list module itself.
  const sourcesPath = join(CLIENT_ROOT, 'server/premium-generated/premiumContractSources.generated.json');
  const typeImport = `import type { EndpointContract } from '@bike4mind/common';`;

  writeFile(
    join(CLIENT_ROOT, 'server/premium-generated/deploymentOpenApi.generated.ts'),
    `${GENERATED_BANNER}// Overwritten by: pnpm --filter @bike4mind/common openapi:generate:deployment\n\n` +
      `import type { OpenApiPatchNode } from '@bike4mind/common';\n\n` +
      `export const deploymentOpenApiPatch: OpenApiPatchNode | null = null;\n`
  );

  const contributors = packages.filter(p => p.contributions.contractsExport);

  if (contributors.length === 0) {
    writeFile(
      outPath,
      `${GENERATED_BANNER}\n${typeImport}\n\nexport const premiumContracts: readonly EndpointContract[] = [];\n`
    );
    writeFile(sourcesPath, '[]\n');
    return;
  }

  contributors.forEach(p => assertModuleSpecifier(p.contributions.contractsExport, p.name, 'contractsExport'));

  const relSpecs = contributors.map(p => {
    const sourceFile = resolveExportToDeclaredPath(p, p.contributions.contractsExport);
    if (!sourceFile) {
      throw new Error(
        `[codegen] cannot resolve contractsExport ${JSON.stringify(p.contributions.contractsExport)} ` +
          `from package "${p.name}" to a declared path - its package.json "exports" map has no ` +
          `plain-string entry for that subpath. See generateContracts().`
      );
    }
    let rel = relative(dirname(outPath), sourceFile).split(sep).join('/').replace(/\.ts$/, '');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    return rel;
  });

  const imports = relSpecs.map((spec, i) => `import { contracts as contracts${i} } from '${spec}';`).join('\n');
  const spreads = contributors.map((_, i) => `  ...contracts${i}`).join(',\n');

  writeFile(
    outPath,
    `${GENERATED_BANNER}\n${typeImport}\n${imports}\n\nexport const premiumContracts: readonly EndpointContract[] = [\n${spreads}\n];\n`
  );
  writeFile(sourcesPath, JSON.stringify(relSpecs, null, 2) + '\n');
}

// --- Generate infra glue ---

// For each premium package that declares `b4mContributions.infra`, emit a thin
// glue file at infra/premium-generated/<name>-infra.generated.ts (<name> is
// b4mContributions.infraGlueName, else the overlay dir) so sst.config.ts
// can import a stable path instead of the hard-coded overlay source path.
//
// TWO forms:
//   overlay PRESENT -> re-export contributeInfra from the package source via a
//     RELATIVE import. Bare specifiers (e.g. @bike4mind/premium-overwatch/infra)
//     cannot be used here: esbuild (which `pnpm sst install` uses to bundle
//     sst.config.ts) externalises symlinked workspace packages (a known
//     evanw/esbuild limitation), leaving the specifier un-bundled and failing at runtime.
//   overlay ABSENT -> export a no-op stub so sst.config.ts can import and call
//     contributeInfra() without the overlay present (open-core fork / CI fork-sim).
//
// The infra/ dir is outside apps/client/ so INFRA_GENERATED_DIR goes up to repo
// root; REPO_ROOT is already derived from CLIENT_ROOT above.

// Parse sst.config.ts to derive which infra overlay dirs are expected - this
// avoids a separate manifest to keep in sync. Any line matching the import pattern
// `infra/premium-generated/<dir>-infra.generated` is an expected glue file, so
// codegen can always generate a no-op for absent overlays, even on first run.
function getExpectedInfraOverlayDirs() {
  const sstConfigPath = join(REPO_ROOT, 'sst.config.ts');
  if (!existsSync(sstConfigPath)) return [];
  const content = readFileSync(sstConfigPath, 'utf8');
  const matches = [...content.matchAll(/infra\/premium-generated\/([a-z0-9-]+)-infra\.generated/g)];
  return [...new Set(matches.map(m => m[1]))];
}

// File-name stem of an overlay's glue: b4mContributions.infraGlueName when set, else its directory.
// The name is interpolated into a path and an import, so it is held to a narrow charset.
const INFRA_GLUE_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function infraGlueNameOf(pkg) {
  const declared = pkg.contributions.infraGlueName;
  if (declared === undefined) return pkg.dir;
  if (typeof declared !== 'string' || !INFRA_GLUE_NAME_RE.test(declared)) {
    throw new Error(
      `[codegen] invalid infraGlueName from package "${pkg.name}": ` +
        `${JSON.stringify(declared)} must be lowercase [a-z0-9] words joined by single hyphens`
    );
  }
  return declared;
}

// Map glue name -> overlay package and check it against sst.config.ts. Runs before any
// generator writes, so a failure leaves the previous generated tree untouched.
function resolveInfraGlue(packages) {
  const presentByDir = new Map();
  for (const pkg of packages) {
    if (!pkg.contributions.infra) continue;
    const glueName = infraGlueNameOf(pkg);
    const prior = presentByDir.get(glueName);
    if (prior) {
      throw new Error(
        `[codegen] infra glue name "${glueName}" is claimed by both "${prior.name}" and "${pkg.name}"`
      );
    }
    presentByDir.set(glueName, pkg);
  }

  // An overlay that declares infra but is not imported by sst.config.ts would have its infra
  // skipped, and the next deploy would remove what it had created. A tree without sst.config.ts
  // (the Docker image builds) deploys no infra, so there is nothing to check.
  const expectedDirs = getExpectedInfraOverlayDirs();
  const deploysInfra = existsSync(join(REPO_ROOT, 'sst.config.ts'));
  const unclaimed = expectedDirs.filter(dir => !presentByDir.has(dir));
  for (const [dir, pkg] of presentByDir) {
    if (deploysInfra && !expectedDirs.includes(dir)) {
      throw new Error(
        `[codegen] packages/premium/${pkg.dir} declares b4mContributions.infra under glue name "${dir}" ` +
          `but sst.config.ts has no matching import, so its infra would not be wired. Either add ` +
          `await import('./infra/premium-generated/${dir}-infra.generated') to sst.config.ts, or set ` +
          `b4mContributions.infraGlueName in its package.json to the name sst.config.ts imports` +
          (unclaimed.length ? ` (unclaimed: ${unclaimed.join(', ')})` : '')
      );
    }
  }
  return { presentByDir, expectedDirs };
}

function generateInfraGlue({ presentByDir, expectedDirs }) {
  ensureDir(INFRA_GENERATED_DIR);

  // Ensure every dir imported by sst.config.ts has a glue file, whether the
  // overlay is present (re-export) or absent (no-op). This is safe on a fresh
  // CI checkout where infra/premium-generated/ has never been populated.
  for (const dir of expectedDirs) {
    const outPath = join(INFRA_GENERATED_DIR, `${dir}-infra.generated.ts`);

    if (presentByDir.has(dir)) {
      // Relative path from infra/premium-generated/ up to the overlay source.
      const relSource = `../../packages/premium/${presentByDir.get(dir).dir}/src/infra`;
      writeFile(
        outPath,
        `${GENERATED_BANNER}
// Relative import: esbuild (used by \`pnpm sst install\`) externalises symlinked
// workspace packages (evanw/esbuild#2483), so a bare @bike4mind/premium-* specifier
// would fail to bundle. A relative .ts source import is bundled+transpiled inline.
export { contributeInfra } from '${relSource}';
export type { ContributeInfraParams } from '${relSource}';
`
      );
    } else {
      writeFile(
        outPath,
        `${GENERATED_BANNER}
// Open-core no-op: no overlay supplies the ${dir} infra glue. Provides a callable stub so
// sst.config.ts can import and call contributeInfra() without the overlay present.
// Record<string, unknown> (not the overlay's ContributeInfraParams) is intentional —
// the stub must compile without the overlay's types when the overlay is absent.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function contributeInfra(_params: Record<string, unknown>): void {}
`
      );
    }
  }
}

// Infra resources an overlay declares as plain data (b4mContributions.infraResources).
// The same literal goes to infra/ (deploy side) and to server-utils (runtime side), so
// the two can never register different lists. Name rules (collisions with core,
// duplicates, bad characters) are applied by both consumers via @bike4mind/infra's
// partitionContributed; this only checks shape, since the values become TS literals.
// The core name list is read from infra/, so it is only as complete as that tree.
const INFRA_RESOURCE_TARGETS = [
  join(INFRA_GENERATED_DIR, 'infraResources.generated.ts'),
  join(REPO_ROOT, 'packages/server-utils/src/premium-generated/infraResources.generated.ts'),
];
// Mirror QUEUE_HELP_MAX, QUEUE_ENTITY_* and QUEUE_REPLAY_VALUES in b4m-core/infra/src/contributions.ts; keep in sync.
const QUEUE_HELP_MAX = { description: 200, replayNote: 400, owner: 64 };
const QUEUE_REPLAY_VALUES = ['safe', 'side-effects', 'unsafe'];
const QUEUE_ENTITY_TYPE_MAX = 64;
const QUEUE_ENTITY_MAX_PATHS = 4;
const QUEUE_ENTITY_PATH_RE = /^[A-Za-z0-9_]{1,64}(\.[A-Za-z0-9_]{1,64}){0,7}$/;

// Version of the infra contract a package was written against. Absent means 1; core refuses a package
// that contributes secrets below its REQUIRED_CONTRACT_LEVEL (b4m-core/infra/src/contributions.ts) at config evaluation.
function readContractLevel(pkg) {
  const raw = pkg.contributions.contractLevel;
  if (raw === undefined) return 1;
  if (!Number.isInteger(raw) || raw < 1) {
    throw new Error(
      `[codegen] invalid b4mContributions.contractLevel from package "${pkg.name}": must be an integer >= 1`
    );
  }
  return raw;
}

function readInfraResources(pkg) {
  const raw = pkg.contributions.infraResources;
  const fail = msg => {
    throw new Error(`[codegen] invalid b4mContributions.infraResources from package "${pkg.name}": ${msg}`);
  };
  if (!isPlainObject(raw)) fail('must be an object');
  const list = field => {
    const value = raw[field] === undefined ? [] : raw[field];
    if (!Array.isArray(value) || !value.every(isPlainObject)) fail(`${field} must be an array of objects`);
    return value;
  };
  const secrets = list('secrets').map(s => {
    if (typeof s.name !== 'string') fail('secret name must be a string');
    if (s.placeholder !== undefined && typeof s.placeholder !== 'string')
      fail(`${s.name}.placeholder must be a string`);
    if (s.env !== undefined && typeof s.env !== 'boolean') fail(`${s.name}.env must be a boolean`);
    if (s.env && s.name.length < 2) fail(`${s.name}.env requires a name of at least two characters for Lambda`);
    return { name: s.name, placeholder: s.placeholder, env: s.env };
  });
  const rotations = list('rotations').map(r => {
    if (typeof r.secret !== 'string') fail('rotation secret must be a string');
    if (typeof r.description !== 'string' || typeof r.rotationProcess !== 'string') {
      fail(`${r.secret} rotation needs string description and rotationProcess`);
    }
    if (!Number.isInteger(r.rotationIntervalDays) || r.rotationIntervalDays <= 0) {
      fail(`${r.secret}.rotationIntervalDays must be a positive integer`);
    }
    if (r.rotationIntervalDays > 365) fail(`${r.secret}.rotationIntervalDays must be at most 365`);
    if (typeof r.isAutomatic !== 'boolean') fail(`${r.secret}.isAutomatic must be a boolean`);
    const { secret, description, rotationIntervalDays, isAutomatic, rotationProcess } = r;
    return { secret, description, rotationIntervalDays, isAutomatic, rotationProcess };
  });
  const optional = (q, field, check, what) => {
    if (q[field] !== undefined && !check(q[field])) fail(`${q.name}.${field} must be ${what}`);
    return q[field];
  };
  const isString = v => typeof v === 'string';
  const isIntBetween = (min, max) => v => Number.isInteger(v) && v >= min && v <= max;
  const help = (q, field) =>
    optional(
      q,
      field,
      v => isString(v) && v.length <= QUEUE_HELP_MAX[field] && GRANT_LABEL_RE.test(v) && !/\p{Cc}/u.test(v),
      `one trimmed line of 1-${QUEUE_HELP_MAX[field]} characters with no control characters`
    );
  const entity = q => {
    const value = optional(
      q,
      'entity',
      v =>
        isPlainObject(v) &&
        isString(v.type) &&
        v.type.length <= QUEUE_ENTITY_TYPE_MAX &&
        GRANT_LABEL_RE.test(v.type) &&
        !/\p{Cc}/u.test(v.type) &&
        Array.isArray(v.paths) &&
        v.paths.length >= 1 &&
        v.paths.length <= QUEUE_ENTITY_MAX_PATHS &&
        v.paths.every(path => isString(path) && QUEUE_ENTITY_PATH_RE.test(path)),
      `{ type, paths } with a one-line type of 1-${QUEUE_ENTITY_TYPE_MAX} characters and 1-${QUEUE_ENTITY_MAX_PATHS} dotted paths`
    );
    return value === undefined ? undefined : { type: value.type, paths: [...value.paths] };
  };
  const queues = list('queues').map(q => {
    for (const field of ['name', 'visibilityTimeout', 'label', 'displayName', 'application']) {
      if (typeof q[field] !== 'string') fail(`queue ${field} must be a string`);
    }
    const tags = optional(q, 'tags', v => isPlainObject(v) && Object.values(v).every(isString), 'an object of strings');
    return {
      name: q.name,
      dlqName: optional(q, 'dlqName', isString, 'a string'),
      visibilityTimeout: q.visibilityTimeout,
      dlqVisibilityTimeout: optional(q, 'dlqVisibilityTimeout', isString, 'a string'),
      retry: optional(q, 'retry', isIntBetween(1, 1000), 'an integer from 1 to 1000'),
      encryption: optional(q, 'encryption', v => ['kms', 'sse-sqs', 'none'].includes(v), "'kms', 'sse-sqs' or 'none'"),
      dlqEncryption: optional(q, 'dlqEncryption', v => ['kms', 'none'].includes(v), "'kms' or 'none'"),
      dlqMessageRetentionSeconds: optional(
        q,
        'dlqMessageRetentionSeconds',
        isIntBetween(60, 1209600),
        'an integer from 60 to 1209600'
      ),
      tags: tags === undefined ? undefined : Object.fromEntries(Object.entries(tags)),
      label: q.label,
      displayName: q.displayName,
      application: q.application,
      description: help(q, 'description'),
      replay: optional(q, 'replay', v => QUEUE_REPLAY_VALUES.includes(v), "'safe', 'side-effects' or 'unsafe'"),
      replayNote: help(q, 'replayNote'),
      owner: help(q, 'owner'),
      entity: entity(q),
    };
  });
  return { secrets, rotations, queues };
}

// Every name core links into Resource: its secrets plus the other SST components declared
// in infra/*.ts, and the built-in App. Null when infra/ is absent (an image install step
// that runs before the source copy): the runtime then registers no contributed secret
// rather than one that might shadow a core name, until a later run sees infra/.
function readCoreResourceNames() {
  const infraDir = join(REPO_ROOT, 'infra');
  if (!existsSync(join(infraDir, 'secrets.ts'))) return null;
  const names = new Set(['App']);
  for (const file of readdirSync(infraDir)
    .filter(f => f.endsWith('.ts'))
    .sort()) {
    const source = readFileSync(join(infraDir, file), 'utf8');
    const code = source
      .split('\n')
      .filter(line => !/^\s*(\/\/|\/?\*)/.test(line))
      .join('\n');
    const captured = [...code.matchAll(/new sst\.[A-Za-z.]+\(\s*'([A-Za-z0-9_]+)'/g)];
    // The contributed secret and queue loops are the only constructors named from data;
    // those names are not core's. Each pattern exempts one constructor, so a second one named
    // the same way is counted as unreadable instead of silently left out.
    const fromData = { 'secrets.ts': [/^\s*spec\.name,/], 'queues.ts': [/^\s*pair\.name,/, /^\s*pair\.dlqName,/] };
    const exempted = new Set();
    const constructors = [...code.matchAll(/new sst\.[A-Za-z.]+\(/g)].filter(m => {
      const rest = code.slice(m.index + m[0].length);
      const pattern = (fromData[file] ?? []).find(p => !exempted.has(p) && p.test(rest));
      if (pattern) exempted.add(pattern);
      return !pattern;
    });
    if (constructors.length !== captured.length) {
      throw new Error(
        `infra/${file}: ${constructors.length - captured.length} sst constructor(s) not named by a ` +
          `single-quoted literal; core resource names cannot be read reliably`
      );
    }
    for (const m of captured) names.add(m[1]);
  }
  return [...names];
}

// Mirrors toEnvKey in b4m-core/resource/src/index.ts; keep in sync.
function toEnvKey(name) {
  if (/^[A-Z0-9_]+$/.test(name)) return name;
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

// Env var names core is known to own: the env form of every core resource, plus every upper-snake
// key in infra/*.ts. This catches accidental collisions only; it is not a sandbox, since a package's
// own code can read process.env. The env example files are not scanned: they list core secrets a
// package may later take over. Null when coreNames is null.
function readCoreEnvNames(coreNames) {
  if (coreNames === null) return null;
  const names = new Set(coreNames.map(toEnvKey));
  const keyPattern = /(?:^|[{,])\s*(?:-\s*)?#?\s*([A-Z][A-Z0-9_]*)\s*[:=]/gm;
  const infraDir = join(REPO_ROOT, 'infra');
  const files = readdirSync(infraDir)
    .filter(f => f.endsWith('.ts'))
    .map(f => join(infraDir, f));
  for (const file of files) {
    for (const m of readFileSync(file, 'utf8').matchAll(keyPattern)) names.add(m[1]);
  }
  return [...names].sort();
}

// Every DLQ label infra/dlqAlarms.ts alarms on, registry-listed or alarm-only. Null when
// infra/ is absent, like the core resource names. A label that is not a string literal
// would be missed, so one fails codegen; the contributed pairs' spec.label is the exception.
function readCoreDlqLabels() {
  const file = join(REPO_ROOT, 'infra/dlqAlarms.ts');
  if (!existsSync(file)) return null;
  const code = readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => !/^\s*(\/\/|\/?\*)/.test(line))
    .join('\n');
  // Only the contributed loop's spec.label is exempt; a second one is reported like any other.
  let contributedLabelSeen = false;
  const computed = [...code.matchAll(/\blabel:\s*(?![\s'"])([^,}\n]+)/g)]
    .map(m => m[1].trim())
    .filter(value => {
      if (value !== 'spec.label' || contributedLabelSeen) return true;
      contributedLabelSeen = true;
      return false;
    });
  if (computed.length > 0) {
    throw new Error(
      `infra/dlqAlarms.ts: DLQ label(s) not written as a string literal: ${computed.join(', ')}. ` +
        'Codegen reads core labels from literals; write the label inline.'
    );
  }
  const labels = [...code.matchAll(/\blabel:\s*(['"])([a-z0-9]+(?:-[a-z0-9]+)*)\1/g)].map(m => m[2]);
  return [...new Set(labels)].sort();
}

function generateInfraResources(packages) {
  const merged = { secrets: [], rotations: [], queues: [] };
  const contractLevels = [];
  for (const pkg of packages) {
    if (
      pkg.contributions.infra === undefined &&
      pkg.contributions.infraResources === undefined &&
      pkg.contributions.contractLevel === undefined
    )
      continue;
    const level = readContractLevel(pkg);
    if (pkg.contributions.infraResources === undefined) continue;
    const { secrets, rotations, queues } = readInfraResources(pkg);
    // The level gates the contributed-secrets contract, so a package that contributes none is not held to it.
    if (secrets.length > 0) contractLevels.push(level);
    merged.secrets.push(...secrets);
    merged.rotations.push(...rotations);
    merged.queues.push(...queues);
  }
  const coreNames = readCoreResourceNames();
  const content =
    `${GENERATED_BANNER}import type { InfraResourceContributions } from '@bike4mind/infra';\n\n` +
    `export const contributedInfraResources: InfraResourceContributions = ${JSON.stringify(merged, null, 2)};\n\n` +
    `export const contributedContractLevels: readonly number[] = [${contractLevels.sort((a, b) => a - b).join(', ')}];\n\n` +
    `export const coreResourceNames: readonly string[] | null = ${JSON.stringify(coreNames)};\n\n` +
    `export const coreEnvNames: readonly string[] | null = ${JSON.stringify(readCoreEnvNames(coreNames))};\n\n` +
    `export const coreDlqLabels: readonly string[] | null = ${JSON.stringify(readCoreDlqLabels())};\n`;
  for (const target of INFRA_RESOURCE_TARGETS) writeFile(target, content);
}

// --- Generate core migrations registry ---

// Same pattern packages/scripts/migrate/migrations/index.test.ts scans with; keep them in sync.
const CORE_MIGRATION_FILE_RE = /^\d{11,14}[-_].+\.ts$/;

// Static imports, not a runtime readdir: the DatabaseMigrator Lambda is esbuild-bundled, so the
// registry has to be resolvable at bundle time. A missing directory (a Docker install layer that
// has only package.json files) writes nothing; the post-COPY regeneration emits the real list.
function generateCoreMigrations() {
  const migrationsDir = join(REPO_ROOT, 'packages/scripts/migrate/migrations');
  if (!existsSync(migrationsDir)) return;
  const files = readdirSync(migrationsDir)
    .filter(f => CORE_MIGRATION_FILE_RE.test(f) && !f.endsWith('.test.ts'))
    .sort();
  const imports = files.map((f, i) => `import migration${i} from './${f.replace(/\.ts$/, '')}';`).join('\n');
  const entries = files.map((_, i) => `  migration${i},`).join('\n');
  writeFile(
    join(migrationsDir, 'core.generated.ts'),
    `${GENERATED_BANNER}\nimport type { MigrationFile } from '@bike4mind/database';\n${imports}\n\n` +
      `export const coreMigrations: MigrationFile[] = [\n${entries}\n];\n`
  );
}

// --- Main ---

const overlays = discoverOverlayPackages();
const packages = overlays.filter(p => p.contributions);
console.log(
  `[codegen] found ${packages.length} premium package(s): ${packages.map(p => p.name).join(', ') || '(none)'}`
);

// Bare-specifier glue only for packages that will actually resolve. Unlinked
// packages get the absent form so a hydrated-but-unlinked tree still typechecks,
// instead of failing every build with cannot-find-module errors.
const linkedPackages = [];
for (const pkg of packages) {
  if (isLinkedIntoClient(pkg.name)) {
    linkedPackages.push(pkg);
    continue;
  }
  console.warn(
    `[codegen] WARNING: packages/premium/${pkg.dir} is hydrated but "${pkg.name}" is not ` +
      `resolvable from apps/client (no node_modules link). Emitting the ABSENT form for its ` +
      `route/nav/API/tool glue so typecheck and builds stay green - its features will NOT be ` +
      `wired. Link it (declare it in apps/client dependencies, or symlink packages/premium/` +
      `${pkg.dir} to node_modules/${pkg.name}) and re-run: pnpm codegen`
  );
}

// In CI, a hydrated-but-unlinked overlay means the pipeline would ship with features
// silently un-wired (console.warn inside a turbo/Actions log is not a control).
// Fail hard so the link breakage surfaces as a red pipeline, not a quiet regression.
if (linkedPackages.length < packages.length && process.env.CI === 'true') {
  console.error('[codegen] refusing to emit absent glue for a hydrated-but-unlinked overlay in CI');
  process.exit(1);
}

const modelsOutsideRegistry = findModelsOutsideRegistry(overlays.filter(p => isLinkedIntoClient(p.name)));
for (const pkg of modelsOutsideRegistry) {
  console.warn(
    `[codegen] WARNING: linked overlay "${pkg.name}" registers mongoose models but declares no ` +
      `b4mContributions.dataSubjectRegistryExport, so the DatabaseMigrator creates none of their collections or ` +
      `indexes and data subject export and erasure skip them. Declare the export.`
  );
}
if (modelsOutsideRegistry.length > 0 && process.env.CI === 'true') {
  console.error('[codegen] refusing to build an overlay whose mongoose models the data-subject registry cannot see');
  process.exit(1);
}

const infraGlue = resolveInfraGlue(packages);

ensureDir(GENERATED_DIR);
ensureDir(SERVER_UTILS_GENERATED_DIR);
// These used to be generated under apps/client; drop a stale copy so nothing resolves to it.
// generateServerHandlerStubs' wipe already covers the server/premium-generated ones.
for (const name of ['premiumAdminSettings', 'premiumEntitlementGrants', 'premiumApiKeyScopes']) {
  rmSync(join(GENERATED_DIR, `${name}.generated.ts`), { force: true });
}
// Bare-specifier glue: linked packages only (an unresolvable import fails every build).
generateSpaRoutes(linkedPackages);
generateNavItems(linkedPackages);
generateRouteIndexing(linkedPackages);
generateNotebookSidenavs(linkedPackages);
generateReplyAccessories(linkedPackages);
const apiStubs = generateApiStubs(linkedPackages);
generateServerHandlerStubs(linkedPackages);
generateApiRouteLoaders(apiStubs);
generatePartnerSignupHooks(linkedPackages);
// Relative-import glue the server and workers load at runtime: linked packages only too. The
// relative path itself resolves without a link, but the overlay source's own imports resolve only
// once pnpm has installed the overlay, which linking it into apps/client implies.
generateLlmTools(linkedPackages);
generateSystemPrompts(linkedPackages);
generateNavigableViews(linkedPackages);
generateAgentExtensions(linkedPackages);
generateToolSideEffects(linkedPackages);
generateAdminSettings(linkedPackages);
generateDataSubjectRegistry(linkedPackages);
generateTutorialOwners(linkedPackages);
generateSlackInteractiveActions(linkedPackages);
generateWorkspaceSessionSettings(linkedPackages);
// Relative-import glue read only at build or deploy time: needs no node_modules link, so it gets
// the full list. Any NEW generator goes in whichever group matches how it imports the overlay.
generateCoreMigrations();
generateMigrations(packages);
generateContracts(packages);
generateInfraGlue(infraGlue);
// No-import glue: pure data copied out of package.json, so it imports the overlay
// not at all and is link-independent for an even simpler reason than the group above.
generateLocalStorageKeyPrefixes(packages);
generateWorkspaceCopyEntitlements(packages);
generateWorkspaceDeniedTools(packages);
generateWorkspaceSurfaces(packages);
generateToolDisplayLabels(packages);
generateToolRunningCopy(packages);
generateSystemPromptCategories(packages);
generateHighRiskTools(packages);
generateIntegrationAuditNames(packages);
generateEntitlementGrants(packages);
generateApiKeyScopes(packages);
generateMcpTools(packages);
generateInfraResources(packages);

console.log('[codegen] done.');
