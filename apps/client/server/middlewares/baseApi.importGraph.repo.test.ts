import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every API route loads baseApi.ts, so its import graph is the floor of every cold start. Walks value
 * imports and top-level require()/import() calls from it and from three common routes through local
 * files, the client aliases, @bike4mind/server-utils, @bike4mind/database and the b4m-core packages
 * (source), and pins what must stay out.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLIENT = path.join(REPO_ROOT, 'apps/client');
const CORE = path.join(REPO_ROOT, 'b4m-core');
const DATABASE_MODELS = path.join(REPO_ROOT, 'packages/database/src/models');

const ENTRIES = [
  'apps/client/server/middlewares/baseApi.ts',
  'apps/client/pages/api/identify.ts',
  'apps/client/pages/api/sessions/index.ts',
  // Fetched on every signed-in app load.
  'apps/client/pages/api/settings/serverConfig.ts',
];

// A route that imports models one file at a time compiles a couple dozen; a barrel compiles hundreds.
const MAX_MODEL_FILES = 50;

// Mirrors the `paths` in apps/client/tsconfig.json.
const CLIENT_ALIASES: Array<[string, string]> = [
  ['@server/', 'server/'],
  ['@pages/', 'pages/'],
  ['@client/', ''],
  ['@/', ''],
];

// Roots whose barrels are the cost being kept off the shared path; a subpath of any is fine.
const FORBIDDEN_ROOTS = [
  '@bike4mind/services',
  '@bike4mind/utils',
  '@bike4mind/database',
  '@bike4mind/fab-pipeline',
  '@bike4mind/llm-adapters',
  '@bike4mind/auth',
];

// Sign-in strategies other than passport-jwt and the MFA setup libraries; they belong to the /api/auth routes alone.
const FORBIDDEN_PACKAGES = [
  'passport-google-oauth20',
  'passport-github',
  'passport-oauth2',
  'passport-facebook',
  '@node-saml/passport-saml',
  'openid-client',
  'disposable-domains',
  '@simplewebauthn/server',
  'qrcode',
];

// Model and search SDKs belong to the routes that call a provider.
const PROVIDER_SDKS = [
  'openai',
  '@anthropic-ai/sdk',
  '@google/genai',
  '@aws-sdk/client-bedrock-runtime',
  'ollama',
  '@opensearch-project/opensearch',
];

// Storage, CDN and queue clients belong to the handlers that write through them.
const WRITE_PATH_CLIENTS = [
  '@aws-sdk/client-s3',
  '@aws-sdk/client-cloudfront',
  '@aws-sdk/client-sqs',
  '@aws-sdk/client-eventbridge',
];

// baseApi's own middlewares and the hot routes use these only on some requests, so they load at first use: the
// CloudWatch SDK inside the metric emitters, undici behind the pinned fetch, axios with the code that sends requests.
const FIRST_USE_PACKAGES = ['@aws-sdk/client-cloudwatch', 'undici', 'axios'];

const FORBIDDEN_FILES = [
  'apps/client/server/auth/passportProviders.ts',
  'apps/client/server/auth/githubStrategy.ts',
  'apps/client/server/auth/appleStrategy.ts',
  'apps/client/server/utils/auth/verifyCallback.ts',
];

const SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

function resolveFile(base: string): string | null {
  // ESM-style sources name their `.ts` siblings with a `.js` extension.
  const candidates = [...SUFFIXES.map(suffix => base + suffix), base.replace(/\.js$/, '.ts')];
  return candidates.find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
}

type ExportTarget = string | { import?: ExportTarget; default?: ExportTarget };

function exportTargetPath(target: ExportTarget | undefined): string | undefined {
  if (!target || typeof target === 'string') return target;
  return exportTargetPath(target.import) ?? exportTargetPath(target.default);
}

function exportFor(exports: Record<string, ExportTarget> | undefined, subpath: string): string | undefined {
  const exact = exportTargetPath(exports?.[`./${subpath}`]);
  if (exact) return exact;
  for (const [key, target] of Object.entries(exports ?? {})) {
    if (!key.endsWith('/*') || !subpath.startsWith(key.slice(2, -1))) continue;
    return exportTargetPath(target)?.replace('*', subpath.slice(key.length - 3));
  }
  return undefined;
}

/** Source file behind a workspace package's subpath export, via its dist target (tsdown keeps the layout). */
function resolveCoreSubpath(pkgDir: string, subpath: string): string {
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, ExportTarget>;
  };
  const target = exportFor(manifest.exports, subpath);
  const fromDist = target?.replace(/^\.\/dist\//, 'src/').replace(/\.(mjs|cjs|js)$/, '');
  const resolved =
    (fromDist && resolveFile(path.join(pkgDir, fromDist))) ?? resolveFile(path.join(pkgDir, 'src', subpath));
  if (!resolved) throw new Error(`cannot map ${path.basename(pkgDir)}/${subpath} to a source file`);
  return resolved;
}

// A forbidden root is both: recorded as reached, and walked into so its own imports still count.
type Resolution = { file?: string; pkg?: string } | null;

function resolveSpecifier(spec: string, fromFile: string): Resolution {
  if (spec.startsWith('.')) {
    const file = resolveFile(path.resolve(path.dirname(fromFile), spec));
    if (!file) throw new Error(`cannot resolve ${spec} from ${fromFile}`);
    return { file };
  }
  for (const [prefix, dir] of CLIENT_ALIASES) {
    if (!spec.startsWith(prefix)) continue;
    const file = resolveFile(path.join(CLIENT, dir, spec.slice(prefix.length)));
    if (!file) throw new Error(`cannot resolve ${spec} from ${fromFile}`);
    return { file };
  }
  if (spec.startsWith('node:')) return null;
  const serverUtils = spec.match(/^@bike4mind\/server-utils\/(.+)$/);
  if (serverUtils) {
    const file = resolveFile(path.join(REPO_ROOT, 'packages/server-utils/src', serverUtils[1]));
    if (!file) throw new Error(`cannot resolve ${spec} from ${fromFile}`);
    return { file };
  }
  const core = spec.match(/^@bike4mind\/([^/]+)(?:\/(.+))?$/);
  const pkgDir =
    core &&
    [path.join(CORE, core[1]), path.join(REPO_ROOT, 'packages', core[1])].find(dir =>
      fs.existsSync(path.join(dir, 'package.json'))
    );
  if (core && pkgDir) {
    const root = `@bike4mind/${core[1]}`;
    if (!core[2] && FORBIDDEN_ROOTS.includes(root)) return { pkg: root, file: path.join(pkgDir, 'src/index.ts') };
    return { file: core[2] ? resolveCoreSubpath(pkgDir, core[2]) : path.join(pkgDir, 'src/index.ts') };
  }
  const parts = spec.split('/');
  return { pkg: spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0] };
}

// An import/export clause holds no `=`, parens or quotes, which keeps `export const x = ...` out.
const STATEMENT = /^[ \t]*(?:import|export)\s+([^;=()'"]*?)\s*from\s*['"]([^'"]+)['"]/gm;
const SIDE_EFFECT = /^[ \t]*import\s*['"]([^'"]+)['"]/gm;
// A require()/import() in an unindented statement runs as the module loads; one inside a function is lazy.
const TOP_LEVEL_CALL =
  /^(?:export\s+)?(?:(?:const|let|var)\s+[^=;]+=\s*)?(?:await\s+)?(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/gm;
// Strings are matched too, so a `//` or `/*` inside one is not taken for a comment.
const STRING_OR_COMMENT = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

// Comments become their newlines only, so the code after a block comment keeps its line start.
function stripComments(source: string): string {
  return source.replace(STRING_OR_COMMENT, token => (token.startsWith('/') ? token.replace(/[^\n]/g, '') : token));
}

// tsc and SWC erase type-only imports, so they load nothing at runtime.
function isTypeOnly(clause: string): boolean {
  if (/^type\s/.test(clause)) return true;
  const named = clause.match(/^\{([^}]*)\}$/);
  if (!named) return false;
  const items = named[1]
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  return items.length > 0 && items.every(item => item.startsWith('type '));
}

function specifiersOf(file: string): string[] {
  const source = stripComments(fs.readFileSync(file, 'utf8'));
  const specs: string[] = [];
  for (const match of source.matchAll(STATEMENT)) if (!isTypeOnly(match[1].trim())) specs.push(match[2]);
  for (const match of source.matchAll(SIDE_EFFECT)) specs.push(match[1]);
  for (const match of source.matchAll(TOP_LEVEL_CALL)) specs.push(match[1]);
  return specs;
}

// files: the first chain that reached each file. packages: one chain per file that imports the package.
type Closure = { files: Map<string, string[]>; packages: Map<string, string[][]> };

function walk(entry: string): Closure {
  const start = path.join(REPO_ROOT, entry);
  const files = new Map<string, string[]>([[start, [entry]]]);
  const packages = new Map<string, string[][]>();
  const queue = [start];
  while (queue.length) {
    const file = queue.shift() as string;
    const chain = files.get(file) as string[];
    for (const spec of specifiersOf(file)) {
      const resolved = resolveSpecifier(spec, file);
      if (!resolved) continue;
      if (resolved.pkg) packages.set(resolved.pkg, [...(packages.get(resolved.pkg) ?? []), chain]);
      if (!resolved.file || files.has(resolved.file)) continue;
      files.set(resolved.file, [...chain, path.relative(REPO_ROOT, resolved.file)]);
      queue.push(resolved.file);
    }
  }
  return { files, packages };
}

const describeChain = (chain: string[] | undefined) => (chain ? `\n  ${chain.join('\n  -> ')}` : '');
const reached = (closure: Closure, dir: string, pattern: RegExp) =>
  [...closure.files.keys()].filter(file => file.startsWith(dir + path.sep) && pattern.test(path.relative(dir, file)));

describe.each(ENTRIES)('%s cold-start import graph', entry => {
  const closure = walk(entry);

  it('still sees the JWT strategy and a model file, so the walk itself is intact', () => {
    expect(closure.files.has(path.join(CLIENT, 'server/auth/auth.ts'))).toBe(true);
    expect(closure.packages.has('passport-jwt')).toBe(true);
    expect(closure.files.has(path.join(DATABASE_MODELS, 'auth/UserModel.ts'))).toBe(true);
  });

  it.each(FORBIDDEN_ROOTS)('does not import the %s root barrel', root => {
    const chain = closure.packages.get(root)?.[0];
    expect(chain, `import a subpath instead; the root is reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it('reaches no models barrel or domain index', () => {
    const barrels = reached(closure, path.join(REPO_ROOT, 'packages/database/src'), /^(models\/(.+\/)?)?index\.ts$/);
    const chains = barrels.map(file => describeChain(closure.files.get(file))).join('\n');
    expect(barrels, `import models from @bike4mind/database/models/<domain>/<Name>Model:${chains}`).toEqual([]);
  });

  it(`compiles at most ${MAX_MODEL_FILES} model files`, () => {
    const models = reached(closure, DATABASE_MODELS, /Model\.ts$/);
    expect(models.length, models.map(file => path.relative(DATABASE_MODELS, file)).join('\n')).toBeLessThanOrEqual(
      MAX_MODEL_FILES
    );
  });

  it.each(FORBIDDEN_PACKAGES)('does not load %s', pkg => {
    const chain = closure.packages.get(pkg)?.[0];
    expect(chain, `only the /api/auth routes may load it; reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it.each(PROVIDER_SDKS)('does not load the %s SDK', pkg => {
    const chain = closure.packages.get(pkg)?.[0];
    expect(chain, `load it where a provider is called; reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it.each(WRITE_PATH_CLIENTS)('does not load %s', pkg => {
    const chain = closure.packages.get(pkg)?.[0];
    expect(chain, `import it inside the handler that uses it; reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it.each(FIRST_USE_PACKAGES)('does not load %s', pkg => {
    const chain = closure.packages.get(pkg)?.[0];
    expect(chain, `import it where it is used, at first use; reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it.each(FORBIDDEN_FILES)('does not load %s', file => {
    const chain = closure.files.get(path.join(REPO_ROOT, file));
    expect(chain, `only the /api/auth routes may load it; reached via:${describeChain(chain)}`).toBeUndefined();
  });
});

// A first-use package a route may load anywhere, or only when every chain to it passes through `via`.
type FirstUseAllowance = string | { pkg: string; via: string };

/** The chains to `pkg` that `allowances` do not cover. */
function unallowedChains(closure: Closure, pkg: string, allowances: FirstUseAllowance[]): string[][] {
  if (allowances.includes(pkg)) return [];
  const via = allowances.flatMap(a => (typeof a === 'object' && a.pkg === pkg ? [a.via] : []));
  return (closure.packages.get(pkg) ?? []).filter(chain => !via.some(file => chain.includes(file)));
}

// The llm-adapters root imports every backend: Anthropic loads the CloudWatch SDK, Ollama undici, local images axios.
const LLM_ADAPTERS_ROOT = 'b4m-core/llm-adapters/src/index.ts';
const LLM_ADAPTERS_ROOT_FIRST_USE: FirstUseAllowance[] = ['@aws-sdk/client-cloudwatch', 'undici', 'axios'].map(pkg => ({
  pkg,
  via: LLM_ADAPTERS_ROOT,
}));

// Hot routes beyond the floor above, each with the roots and first-use packages it may still load.
const HOT_ROUTES: Array<[string, string[], FirstUseAllowance[]?]> = [
  ['apps/client/pages/api/projects/index.ts', []],
  // modelAvailability pulls the BFL image provider, whose service imports axios.
  ['apps/client/pages/api/v1/video-models.ts', [], ['axios']],
  ['apps/client/pages/api/v1/music-models.ts', [], ['axios']],
  ['apps/client/pages/api/ai/audio-providers.ts', []],
  ['apps/client/pages/api/spaces/domain-suggestions.ts', []],
  // getAvailableModels lives in the llm-adapters root next to every backend it lists.
  // usableModel reaches modelAvailability and the BFL image service, which imports axios.
  ['apps/client/pages/api/tutorials/run.ts', ['@bike4mind/llm-adapters'], ['axios', ...LLM_ADAPTERS_ROOT_FIRST_USE]],
  ['apps/client/pages/api/settings/fetch.ts', []],
  ['apps/client/pages/api/callable-functions/status.ts', []],
  ['apps/client/pages/api/[...unmatchedApiPath].ts', []],
  // An unmatched two-segment path lands here before the catch-all.
  ['apps/client/pages/api/[type]/[id]/index.ts', []],
  // The access checks routes outside this repo load through @server/entitlements.
  ['apps/client/server/entitlements/index.ts', []],
  // Called by the browser on app load.
  ['apps/client/pages/api/inbox/index.ts', []],
  ['apps/client/pages/api/websocket/ticket.ts', []],
  ['apps/client/pages/api/users/[id]/userInvites.ts', []],
  ['apps/client/pages/api/help/index.ts', []],
  ['apps/client/pages/api/sessions/shared.ts', []],
  ['apps/client/pages/api/sessions/favorites.ts', []],
  ['apps/client/pages/api/sessions/[id]/index.ts', []],
  ['apps/client/pages/api/files/index.ts', []],
  ['apps/client/pages/api/files/createFabFile.ts', []],
  // ChatCompletionInvoke checks the requested model against getAvailableModels, which lives in the llm-adapters root.
  ['apps/client/pages/api/chat.ts', ['@bike4mind/llm-adapters'], LLM_ADAPTERS_ROOT_FIRST_USE],
  ['apps/client/pages/api/ai/llm.ts', ['@bike4mind/llm-adapters'], LLM_ADAPTERS_ROOT_FIRST_USE],
  ['apps/client/pages/api/ai/generate-image.ts', []],
  ['apps/client/pages/api/agents/index.ts', []],
  ['apps/client/pages/api/help/recently-viewed.ts', []],
  ['apps/client/pages/api/organizations/index.ts', []],
  ['apps/client/pages/api/organizations/domain-suggestions.ts', []],
  ['apps/client/pages/api/users/[id]/friend-requests.ts', []],
  ['apps/client/pages/api/users/[id]/activities/index.ts', []],
  ['apps/client/pages/api/gears/status.ts', []],
  ['apps/client/pages/api/stripe/subscription-plans.ts', []],
  // callerModelList lists models through getAvailableModels, which lives in the llm-adapters root.
  ['apps/client/pages/api/models.ts', ['@bike4mind/llm-adapters'], LLM_ADAPTERS_ROOT_FIRST_USE],
  ['apps/client/pages/api/models/stats.ts', []],
  ['apps/client/pages/api/modals/index.ts', []],
  ['apps/client/pages/api/entitlements/index.ts', []],
  ['apps/client/pages/api/v1/whats-new.ts', []],
  ['apps/client/pages/api/analytics/log-event.ts', []],
  ['apps/client/pages/api/analytics/visit.ts', []],
  ['apps/client/pages/api/analytics/page.ts', []],
  ['apps/client/pages/api/analytics/desktop-download.ts', []],
  ['apps/client/pages/api/v1/sessions/index.ts', []],
  ['apps/client/pages/api/sessions/[id]/agents.ts', []],
  ['apps/client/pages/api/sessions/[id]/files.ts', []],
  ['apps/client/pages/api/files/byIds.ts', []],
  ['apps/client/pages/api/mcp-servers/index.ts', []],
  ['apps/client/pages/api/mcp-connections/index.ts', []],
  ['apps/client/pages/api/admin/llm-models/configurations.ts', []],
  ['apps/client/pages/api/v1/image-jobs/[id]/index.ts', []],
  ['apps/client/pages/api/publish/artifacts/index.ts', []],
  ['apps/client/pages/api/skills/index.ts', []],
  ['apps/client/pages/api/organizations/[id]/index.ts', []],
  ['apps/client/pages/api/organizations/[id]/members/index.ts', []],
  ['apps/client/pages/api/users/[id]/projects.ts', []],
  ['apps/client/pages/api/v1/personas/index.ts', []],
  ['apps/client/pages/api/quests/[id]/client-timing.ts', []],
  ['apps/client/pages/api/v1/client-config/public.ts', []],
  ['apps/client/pages/api/v1/whats-new/media/[id]/[asset].ts', []],
  // Account and auth routes: MFA status, the lake list, token refresh and the key and usage pages.
  ['apps/client/pages/api/auth/mfa/status.ts', []],
  ['apps/client/pages/api/data-lakes/index.ts', []],
  ['apps/client/pages/api/auth/refreshToken.ts', []],
  ['apps/client/pages/api/oauth/refresh.ts', []],
  ['apps/client/pages/api/oauth/code.ts', []],
  ['apps/client/pages/api/oauth/device/token.ts', []],
  ['apps/client/pages/api/v1/me.ts', []],
  ['apps/client/pages/api/api-keys/index.ts', []],
  ['apps/client/pages/api/user-api-keys/index.ts', []],
  ['apps/client/pages/api/usage/index.ts', []],
  ['apps/client/pages/api/referrals/summary.ts', []],
  // Starting a realtime voice call: its load time is time the caller waits before the call connects.
  ['apps/client/pages/api/voice/realtime/sessions.ts', []],
  // Saving each exchange of a realtime voice call, once per turn while the call runs.
  ['apps/client/pages/api/voice/realtime/sessions/[id]/turns.ts', []],
  // The caller's memory for a realtime voice call: a lookup waits on it while the caller listens to silence.
  ['apps/client/pages/api/voice/realtime/memory.ts', []],
  // Shared modules that many routes import for one helper: the pinned fetch and the LLM backends load at first use.
  ['packages/server-utils/src/utils/ssrfProtection.ts', []],
  ['packages/server-utils/src/services/operationsModelService.ts', []],
  ['b4m-core/services/src/userApiKeyService/index.ts', []],
  ['b4m-core/services/src/creditService/index.ts', []],
  ['b4m-core/services/src/userService/signupRisk.ts', []],
  ['b4m-core/services/src/llm/tools/implementation/webfetch/index.ts', []],
  ['packages/database/src/mongoose.ts', []],
];

describe.each(HOT_ROUTES)('%s root barrels', (entry, allowed, allowedFirstUse = []) => {
  const closure = walk(entry);

  it.each(FORBIDDEN_ROOTS.filter(root => !allowed.includes(root)))('does not import the %s root barrel', root => {
    const chain = closure.packages.get(root)?.[0];
    expect(chain, `import a subpath instead; the root is reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it.each(FIRST_USE_PACKAGES.filter(pkg => !allowedFirstUse.includes(pkg)))('loads %s only as allowed', pkg => {
    const chains = unallowedChains(closure, pkg, allowedFirstUse);
    expect(
      chains,
      `import it where it is used, at first use; reached via:${chains.map(describeChain).join('')}`
    ).toEqual([]);
  });

  it('reaches no models barrel or domain index', () => {
    const barrels = reached(closure, path.join(REPO_ROOT, 'packages/database/src'), /^(models\/(.+\/)?)?index\.ts$/);
    const chains = barrels.map(file => describeChain(closure.files.get(file))).join('\n');
    expect(barrels, `import models from @bike4mind/database/models/<domain>/<Name>Model:${chains}`).toEqual([]);
  });
});

// Routes that keep more than the shared lists off their static graph: write-path and Lambda clients behind lazy imports.
const ROUTE_FORBIDDEN_PACKAGES: Array<[string, string[]]> = [
  ['apps/client/pages/api/sessions/[id]/index.ts', [...WRITE_PATH_CLIENTS, '@aws-sdk/client-apigatewaymanagementapi']],
  ['apps/client/pages/api/mcp-servers/index.ts', ['@aws-sdk/client-lambda']],
];

describe.each(ROUTE_FORBIDDEN_PACKAGES)('%s lazy clients', (entry, packages) => {
  const closure = walk(entry);

  it.each(packages)('does not load %s', pkg => {
    const chain = closure.packages.get(pkg)?.[0];
    expect(chain, `import it inside the handler that uses it; reached via:${describeChain(chain)}`).toBeUndefined();
  });
});

describe('cold-start import graph walker', () => {
  it('reaches baseApi and the session search from /api/sessions', () => {
    const sessions = walk('apps/client/pages/api/sessions/index.ts');
    expect(sessions.files.has(path.join(CLIENT, 'server/middlewares/baseApi.ts'))).toBe(true);
    expect(sessions.files.has(path.join(CORE, 'services/src/sessionService/searchOwn.ts'))).toBe(true);
  });

  it('sees the strategies and verifyCallback from passportProviders.ts', () => {
    const providers = walk('apps/client/server/auth/passportProviders.ts');
    expect(providers.packages.has('passport-google-oauth20')).toBe(true);
    expect(providers.packages.has('@node-saml/passport-saml')).toBe(true);
    expect(providers.files.has(path.join(CLIENT, 'server/utils/auth/verifyCallback.ts'))).toBe(true);
  });

  it('walks into an allowed root barrel, so a first-use package it loads is still seen', () => {
    const models = walk('apps/client/pages/api/models.ts');
    expect(models.packages.has('@bike4mind/llm-adapters')).toBe(true);
    expect(models.packages.get('axios')?.[0]).toContain(LLM_ADAPTERS_ROOT);
  });

  it('still reports a first-use package reached outside the root it is allowed through', () => {
    // tutorials/run reaches axios through the llm-adapters root and, separately, through modelAvailability.
    const run = walk('apps/client/pages/api/tutorials/run.ts');
    expect(unallowedChains(run, 'undici', LLM_ADAPTERS_ROOT_FIRST_USE)).toEqual([]);
    const direct = unallowedChains(run, 'axios', LLM_ADAPTERS_ROOT_FIRST_USE);
    expect(direct.length).toBeGreaterThan(0);
    expect(direct.flat()).not.toContain(LLM_ADAPTERS_ROOT);
    expect(direct.flat()).toContain('packages/server-utils/src/generationJobs/modelAvailability.ts');
  });

  it('follows @bike4mind/database subpaths, including the per-model wildcard', () => {
    const ability = walk('packages/server-utils/src/auth/ability.ts');
    expect(ability.files.has(path.join(REPO_ROOT, 'packages/database/src/utils/ability.ts'))).toBe(true);
    expect(ability.files.has(path.join(DATABASE_MODELS, 'content/ProjectModel.ts'))).toBe(true);
  });
});
