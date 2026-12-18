import { defineConfig, globalIgnores } from 'eslint/config';
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import nextPlugin from '@next/eslint-plugin-next';
import reactPlugin from 'eslint-plugin-react';
import reactHooksPlugin from 'eslint-plugin-react-hooks';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import noRawEntityResponse from './eslint-rules/no-raw-entity-response.mjs';
import noRawAdminJoy from './eslint-rules/no-raw-admin-joy.mjs';
import noContentInLogMessage from './eslint-rules/no-content-in-log-message.mjs';
import noWorkersServerBridge from './eslint-rules/no-workers-server-bridge.mjs';
import noDirectDecryptSecret from './eslint-rules/no-direct-decrypt-secret.mjs';
import requireUpdateValidators from './eslint-rules/require-update-validators.mjs';

/**
 * ESLint Flat Config for Bike4Mind Monorepo
 *
 * Consolidated configuration for:
 * - Root TypeScript files
 * - apps/client (Next.js + React)
 * - b4m-core packages (with import restrictions)
 * - packages/*
 */
// Core server packages under the no-console rule (see the block that uses these). Append as packages convert.
const CORE_NO_CONSOLE_SRC = [
  'b4m-core/db-core',
  'b4m-core/agents',
  'b4m-core/utils',
  'b4m-core/llm-adapters',
  'packages/database',
  'b4m-core/services',
  'b4m-core/common',
].map(pkg => `${pkg}/src/**/*.{ts,tsx,mts,cts}`);
const CORE_NO_CONSOLE_EXEMPT_SCRIPTS = [
  'b4m-core/llm-adapters/src/syncModelDescriptions.ts',
  'packages/database/src/seeds/regenerateModelPriceSeed.ts',
  'packages/database/src/seeds/regenerateModelCatalogSeed.ts',
  'packages/database/src/utils/testModelStats.ts',
  'b4m-core/common/src/openapi/generate.ts',
  'b4m-core/common/src/openapi/generateDeployment.ts',
];

// B4Mv3 Track 1 — deprecated facade import restrictions.
// Extracted as consts so they can be spread into blocks that also carry other rules.
// flat-config last-rule-wins means only the last matching no-restricted-imports rule
// takes effect per file — each block covering a given file scope must carry ALL restrictions.
const b4mv3RestrictedPaths = [
  // @bike4mind/utils deprecated symbols
  {
    name: '@bike4mind/utils',
    importNames: ['Logger', 'ILogger', 'LogLevel'],
    message:
      'Import logging symbols from @bike4mind/observability instead. See B4Mv3 #7842 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
  {
    name: '@bike4mind/utils',
    importNames: [
      'SmartChunker',
      'ChunkSchema',
      'Chunk',
      'URL_REGEX',
      'detectURLs',
      'hasURLs',
      'urlExists',
      'fetchAndParseURL',
      'validateUrlForFetch',
      'isPrivateIP',
      'isPrivateOrInternalHostname',
      'EmbeddingModelProvider',
      'EmbeddingModelInfo',
      'BEDROCK_EMBEDDING_MODEL_MAP',
      'OPENAI_EMBEDDING_MODEL_MAP',
      'VOYAGEAI_EMBEDDING_MODEL_MAP',
      'BaseStorage',
      'S3Storage',
    ],
    message:
      'Import from @bike4mind/fab-pipeline instead. See B4Mv3 #7845 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
  {
    name: '@bike4mind/utils',
    importNames: [
      'ApiKeyTable',
      'getLlmByModel',
      'getAvailableModels',
      'getExpiringModels',
      'logExpiringModels',
      'resolveDeprecatedModelId',
      'PipelineTimer',
      'ICompletionBackend',
      'ICompletionOptions',
      'ICompletionOptionTools',
      'ICompletionResponse',
      'ICompletionResponseChunk',
      'ITokenizingBackend',
      'CompletionInfo',
      'CompletionCallback',
      'IChoice',
      'IChoiceEnd',
      'IChoiceStream',
      'IChoiceEndStop',
      'IChoiceEndComplete',
      'IChoiceEndToolUse',
      'ChoiceStatus',
      'ChoiceEndReason',
      'DEFAULT_MAX_TOOL_CALLS',
      'DEFAULT_MAX_PARALLEL_TOOLS',
      'OllamaBackend',
      'OpenAIBackend',
      'AnthropicBackend',
      'AnthropicBedrockBackend',
      'AnthropicBatchService',
      'AWSBackend',
      'BFLBackend',
      'GeminiBackend',
      'UndifferentiatedBedrockBackend',
      'XAIBackend',
      'BatchTransformRequest',
      'BatchStatus',
      'BatchItemResult',
      'BatchSubmitResult',
    ],
    message:
      'Import from @bike4mind/llm-adapters instead. See B4Mv3 #7844 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
  {
    name: '@bike4mind/utils/llm/backend',
    message:
      'Import from @bike4mind/llm-adapters/backend instead. See B4Mv3 #7844 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
  // @bike4mind/services deprecated symbols
  {
    name: '@bike4mind/services',
    importNames: ['AuthTokenGeneratorService'],
    message:
      'Import AuthTokenGeneratorService from @bike4mind/auth instead. See B4Mv3 #7846 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
  {
    name: '@bike4mind/services/apiKeyService',
    message:
      'Import from @bike4mind/auth/apiKeyService instead. See B4Mv3 #7846 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
  {
    name: '@bike4mind/services/mfaService/utils',
    message:
      'Import from @bike4mind/auth/mfaService/utils instead. See B4Mv3 #7846 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
  {
    name: '@bike4mind/services/utils/crypto',
    message:
      'Import safeCompareTokens from @bike4mind/auth/crypto instead. See B4Mv3 #7846 and docs/architecture/b4mv3-subpath-export-audit.md.',
  },
];

const b4mv3RestrictedPatterns = [
  {
    group: ['@bike4mind/utils/llm/backend/*'],
    message: 'Import from @bike4mind/llm-adapters/backend instead. See B4Mv3 #7844.',
  },
  {
    group: ['@bike4mind/database/src', '@bike4mind/database/src/*', '@bike4mind/database/src/**'],
    message:
      'Import from @bike4mind/database (root) or domain sub-paths (./auth, ./content, ./social, ./billing, ./ai, ./infra). See B4Mv3 #8808.',
  },
  // Note: b4m-core/{common,services,utils} blocks have isolated no-restricted-imports rules that
  // firewall the entire @bike4mind/database package — a deep-path ban there is redundant.
];

// #9627 guardrail — filesystem tree-walking is banned in test files anywhere under
// apps/client/pages/**. Next compiles everything under pages/ as a route and dependency-traces it
// with NFT (Node File Tracing); a test that walks the project tree (readdir/opendir/glob over
// computed paths) defeats NFT static analysis (it can't predict the paths) and traces the WHOLE
// project into the server Lambda, blowing past AWS's 250MB unzipped limit and failing server-side
// preview deploys. fs-scanning tests belong OUTSIDE pages/ (e.g. apps/client/server/__tests__/).
// We target the tree-walk call/import signature rather than the `fs` import itself, so legitimate
// temp-file I/O (writeFileSync/existsSync in files/__tests__/download.test.ts) is not falsely
// flagged. Scope is ALL of pages/ (not just pages/api/) because NFT route-traces the entire pages/
// tree — a walker at pages/__tests__/ would over-trace identically (#9627 bot-review P3).
//
// Covered: bare calls (`readdirSync(dir)`), member calls (`fs.readdirSync(dir)`/`fsPromises.glob`),
// and named imports INCLUDING aliases (`import { readdirSync as walk }`) from (node:)fs[/promises] —
// the import selector matches `imported.name`, so an alias can't bypass it. CJS require destructuring
// (`const { readdirSync } = require('fs')`, incl. aliased `{ readdirSync: walk }`) is covered too.
// Not covered (documented extension point — add a selector here if it appears): third-party globs
// (fast-glob/globby/glob), whose entrypoints are unbounded and risk false positives if name-banned.
const TREE_WALK_NAMES = '^(readdir|readdirSync|opendir|opendirSync|glob|globSync)$';
const WALK_MESSAGE =
  'Do not walk the filesystem (readdir/opendir/glob) in tests under pages/ (#9627): Next traces ' +
  'these as routes, and the dynamic reads pull the whole project into the server Lambda (>250MB, ' +
  'breaks preview deploys). Move fs-scanning tests out of pages/ — e.g. to apps/client/server/__tests__/.';
// Ban window.open in client UI code: it opens a popup WINDOW rather than a tab in Safari (whose
// default is windows unless the user has switched "Open pages in tabs instead of windows" to
// Automatically), and in EVERY browser the moment a feature string is passed - even just
// 'noopener'. openInNewTab() synthesises an <a target="_blank" rel="noopener noreferrer"> click,
// which opens a tab and applies both protections at open time.
//
// This rule exists because fixing the call sites alone did not hold: the same defect was fixed once
// for a single screen and ten other call sites kept the old behaviour, with nothing to stop an
// eleventh appearing. Scoped to apps/client/app/** (the SPA's UI); apps/client/pages/** is the
// Pages-API backend, where there is no window to open.
//
// Covered by the selectors below: `window.open(...)` and its `globalThis`/`self` aliases. The bare
// `open(url)` form is covered by no-restricted-globals in the same block instead - a syntax
// selector cannot tell the global from a local binding, and this codebase has plenty of callable
// locals named `open` (zustand setters like `set(state => ({ open: open(state.open) }))`), which a
// selector flags and scope analysis correctly ignores.
//
// NOT covered (and deliberately so): the string form `vi.spyOn(window, 'open')`, which tests use
// to prove the helper does NOT reach for it.
const WINDOW_OPEN_MESSAGE =
  'Use openInNewTab() from @client/app/utils/externalLinks instead of window.open: window.open ' +
  'spawns a popup WINDOW rather than a tab in Safari, and in all browsers as soon as any feature ' +
  'string is passed. If a popup is genuinely intended (an OAuth flow, a print view), add an ' +
  'eslint-disable with a comment saying why.';
const noWindowOpenInClientUi = [
  // `window.open(url)` / `globalThis.open(url)` / `self.open(url)`
  {
    selector: `CallExpression[callee.object.name=/^(window|globalThis|self)$/][callee.property.name='open']`,
    message: WINDOW_OPEN_MESSAGE,
  },
];
// Material UI palette tokens are inert under Joy, and fail silently. Joy's palette has no
// `main`/`light`/`dark`/`contrastText` key on any colour family, and no `error`/`info`/`secondary`/
// `action`/`grey` family at all, so `sx={{ color: 'primary.main' }}` resolves to nothing, the
// browser rejects the leftover literal as a CSS value, and the entire declaration is dropped. No
// error, no warning - the rule simply never applies, and it reads as working code in review.
//
// This rule exists because 52 of them had accumulated across 21 files before one was noticed:
// `primary.main` is what every Material UI example on the internet shows, and nothing in the
// toolchain distinguishes it from a token that works.
//
// Scoped to apps/client/app/** - the Joy SPA. apps/client/pages/** is the API backend, and the
// `border.light` / `inbox.border.light` tokens this codebase really does define are excluded by
// anchoring on the palette FAMILY name rather than on the `.light` suffix alone.
//
// Only plain string literals are matched, which is how these are written in practice
// (`sx={{ color: 'primary.main' }}`). A computed `${family}.main` template would slip through;
// that is accepted, since matching template parts would false-flag any string ending in `.dark`.
//
// `[.]` rather than `\.`: these selectors are ordinary JS strings, and `'\.'` collapses to `'.'`
// there, which would silently widen the dot to "any character". Same hazard the fs selectors below
// spell around.
const JOY_PALETTE_FAMILIES = 'primary|neutral|danger|success|warning|common|text|background';
const MUI_ONLY_FAMILIES = 'error|info|secondary|action|grey';
const MUI_SHADE_KEYS = 'main|light|dark|contrastText';
// Material keys that exist on no Joy family, so they are dead even on a family Joy does have.
const MUI_ONLY_JOY_FAMILY_KEYS = 'background[.](default|paper)|text[.]disabled';
// Keys a Material palette family is actually addressed by. Deliberately enumerated rather than
// `[a-zA-Z]+`, so a legitimate non-palette string such as 'error.message' stays unflagged.
// The shade keys are omitted here on purpose: the first selector already covers them for these
// families, and listing them twice makes a single 'error.main' report the same error twice.
// Caveat worth knowing before extending: `[0-9]{2,3}` would also match a dotted i18n or
// HTTP-status key shaped 'error.404'. None exist in this tree today; if one appears, drop the
// numeric alternative and enumerate the shades instead of loosening the family list.
const MUI_ONLY_FAMILY_KEYS =
  '[0-9]{2,3}|A[0-9]{3}|hover|selected|active|focus|disabled|disabledBackground|' +
  '(?:hover|selected|disabled|focus|activated)Opacity|(?:main|light|dark)Channel|' +
  'plainColor|softColor|softBg|solidBg|solidColor|outlinedColor|outlinedBorder';
const DEAD_PALETTE_MESSAGE =
  'Material UI palette token: Joy has no main/light/dark/contrastText key, and no ' +
  'error/info/secondary/action/grey family, so this value resolves to nothing and the whole CSS ' +
  'declaration is silently dropped. Use the Joy token for the role - text/icon: ' +
  '<family>.plainColor (<family>.softColor on a matching softBg); border: <family>.outlinedBorder; ' +
  'fill: <family>.solidBg; hover fill: <family>.solidHoverBg. For the dead families: error -> ' +
  'danger, info -> primary, secondary -> neutral, action.hover -> neutral.plainHoverBg.';
const noDeadPaletteTokens = [
  // A Joy family (or a Material-only one) carrying a Material shade key: 'primary.main', 'error.main'.
  {
    selector: `Literal[value=/^(${JOY_PALETTE_FAMILIES}|${MUI_ONLY_FAMILIES})[.](${MUI_SHADE_KEYS})$/]`,
    message: DEAD_PALETTE_MESSAGE,
  },
  // A Material-only family, whatever the key: 'info.300', 'secondary.500', 'action.hover'.
  {
    selector: `Literal[value=/^(${MUI_ONLY_FAMILIES})[.](${MUI_ONLY_FAMILY_KEYS})$/]`,
    message: DEAD_PALETTE_MESSAGE,
  },
  // A Material-only key on a family Joy does have: 'background.paper', 'text.disabled'.
  {
    selector: `Literal[value=/^(${MUI_ONLY_JOY_FAMILY_KEYS})$/]`,
    message: DEAD_PALETTE_MESSAGE,
  },
];

const RANDOM_UUID_MESSAGE =
  "crypto.randomUUID is undefined outside secure contexts (plain-http LAN). Use randomUuid from '@bike4mind/common'.";
const noRandomUUIDAccess = [
  { selector: "MemberExpression[property.name='randomUUID']", message: RANDOM_UUID_MESSAGE },
  { selector: "MemberExpression[property.value='randomUUID']", message: RANDOM_UUID_MESSAGE },
  { selector: "ObjectPattern > Property[key.name='randomUUID']", message: RANDOM_UUID_MESSAGE },
  { selector: "ObjectPattern > Property[key.value='randomUUID']", message: RANDOM_UUID_MESSAGE },
  { selector: "BinaryExpression[operator='in'][left.value='randomUUID']", message: RANDOM_UUID_MESSAGE },
];
const spaRestrictedSyntax = [...noWindowOpenInClientUi, ...noDeadPaletteTokens];

// A regex can only recognise a token shape. It cannot know that `primary.25` or `warning.550` name
// a shade this palette does not have, or that `neutral.outlinedHoverBorder` was a Joy key that a
// version bump removed - those are just as dead, and only the built theme can tell. That half is
// apps/client/app/utils/themes/palette.test.ts, which resolves every palette string in the SPA
// against the theme. Keep the two together: neither is sufficient alone.
const noTreeWalkInPagesTests = [
  // bare call: `readdirSync(dir)` (named/destructured import)
  { selector: `CallExpression[callee.name=/${TREE_WALK_NAMES}/]`, message: WALK_MESSAGE },
  // member call: `fs.readdirSync(dir)` / `fsPromises.glob(pat)`
  { selector: `CallExpression[callee.property.name=/${TREE_WALK_NAMES}/]`, message: WALK_MESSAGE },
  // named import incl. alias: `import { readdirSync as walk } from 'node:fs'` (matches imported.name).
  // `.` stands in for `/` in the source regex — esquery's selector parser mis-handles an escaped `\/`.
  {
    selector: `ImportDeclaration[source.value=/^(node:)?fs(.promises)?$/] ImportSpecifier[imported.name=/${TREE_WALK_NAMES}/]`,
    message: WALK_MESSAGE,
  },
  // CJS require destructure: `const { readdirSync } = require('fs')` (incl. aliased `{ readdirSync: walk }`).
  // Matches the property KEY (the original fs export), so an aliased local binding can't bypass it. The
  // plain (non-aliased) call is already caught by the bare-call selector; this also covers the aliased form.
  {
    selector: `VariableDeclarator[init.callee.name='require'][init.arguments.0.value=/^(node:)?fs(.promises)?$/] ObjectPattern Property[key.name=/${TREE_WALK_NAMES}/]`,
    message: WALK_MESSAGE,
  },
];

// apps/workers/tsconfig.json wires an interim one-way bridge (@server/*, @client/*, etc. resolve
// into apps/client) so apps/workers can reuse apps/client/server code while it is extracted into
// its own package. The bridge is one-way: apps/client must never import back from apps/workers, or
// the two workspaces would cycle. Extracted as a const, spread into every apps/client block that
// owns no-restricted-imports (see the b4mv3RestrictedPaths comment above for why - flat-config
// no-restricted-imports is last-rule-wins per file, not merged across blocks).
const WORKERS_BOUNDARY_MESSAGE =
  'apps/client must never depend on apps/workers; shared code belongs in apps/client/server (or a ' +
  'shared package) and workers import it.';
const noWorkersImportInClient = [
  {
    group: ['@workers', '@bike4mind/workers', '**/apps/workers/**', '**/workers/src/**'],
    message: WORKERS_BOUNDARY_MESSAGE,
  },
];

// The relay ships as its own container image (apps/relay). Neither its code nor the `ws` server
// library may enter the Next.js or Lambda bundles, so apps/client, apps/workers and
// packages/server-utils (bundled by both) carry this ban. Spread into every block there that owns
// no-restricted-imports, for the last-rule-wins reason above.
const RELAY_BOUNDARY_MESSAGE =
  'Relay code and the ws library stay out of the Next.js and Lambda bundles; the relay is its own ' +
  'container image (apps/relay).';
const noRelayImports = {
  paths: [{ name: 'ws', message: RELAY_BOUNDARY_MESSAGE }],
  patterns: [{ group: ['@bike4mind/relay', '@bike4mind/relay/*', '**/apps/relay/**'], message: RELAY_BOUNDARY_MESSAGE }],
};

// Root-barrel imports that vitest pays for on every test file that reaches them. Next's
// optimizePackageImports rewrites these for the app bundle, but vitest loads the barrel as-is:
// `@mui/icons-material` alone requires ~10k icon modules (a third of the client shard's import
// time), and `lodash` loads the whole library for one function. Spread into every apps/client
// block that owns no-restricted-imports, for the last-rule-wins reason above, and into the
// packages/server-utils block, since the shared server code moved there from apps/client.
const noHeavyBarrelImportsInClient = [
  {
    name: '@mui/icons-material',
    allowImportNames: ['SvgIconComponent'],
    message: "Import each icon from its own module: `import Close from '@mui/icons-material/Close'`.",
  },
  {
    name: 'lodash',
    message: "Import each function from its own module: `import debounce from 'lodash/debounce'`.",
  },
];

// apps/workers has no react/next/mui dependency (see apps/workers/package.json) and must stay that
// way - it runs EventBridge Lambda handlers and a self-host job runner, neither of which renders
// anything. Scoped to apps/client/app specifically (not @client/* broadly), since apps/workers
// legitimately imports non-UI apps/client code (e.g. @client/lib/userSubscriptions/constants) through
// the same bridge described above.
const WORKERS_NO_UI_MESSAGE =
  'apps/workers must never import UI code (React, Next.js, MUI). Workers are backend job/event ' +
  'runners; shared logic belongs in apps/client/server (imported via @server/*) or a shared package.';
const noUiImportsInWorkers = {
  paths: [
    { name: 'react', message: WORKERS_NO_UI_MESSAGE },
    { name: 'react-dom', message: WORKERS_NO_UI_MESSAGE },
    { name: 'next', message: WORKERS_NO_UI_MESSAGE },
  ],
  // @/app and @pages too: apps/workers/tsconfig.json maps @/* and @pages/* into apps/client.
  // **/client/app catches the same UI code reached by a relative path. Each entry is bare because a
  // gitignore-style `x` matches `x` and every `x/...`, while `x/*` would miss the bare directory.
  patterns: [
    {
      group: ['@client/app', '@/app', '@pages', '**/client/app', 'react/*', 'react-dom/*', 'next/*', '@mui/*'],
      message: WORKERS_NO_UI_MESSAGE,
    },
  ],
};

// @bike4mind/server-utils sits below both apps: apps/client and apps/workers import it, so an import
// back into either (directly or through their @server/@client/@pages/@public/@/@workers aliases)
// would cycle, and it runs in Lambdas and the self-host worker, so no UI code either.
const SERVER_UTILS_BOUNDARY_MESSAGE =
  '@bike4mind/server-utils must not import from apps/client, apps/workers or UI code. Move the ' +
  'dependency into the package first, or keep the importing code in the app.';
const SERVER_UTILS_BOUNDARY = {
  paths: [
    { name: 'react', message: SERVER_UTILS_BOUNDARY_MESSAGE },
    { name: 'react-dom', message: SERVER_UTILS_BOUNDARY_MESSAGE },
    { name: 'next', message: SERVER_UTILS_BOUNDARY_MESSAGE },
  ],
  patterns: [
    {
      // Bare entries for the same reason as noUiImportsInWorkers: `x` matches `x` and every `x/...`.
      group: [
        '**/apps/**',
        '@server',
        '@client',
        '@pages',
        '@public',
        '@/*',
        '@workers',
        '@bike4mind/client',
        '@bike4mind/workers',
        'react/*',
        'react-dom/*',
        'next/*',
        '@mui/*',
      ],
      message: SERVER_UTILS_BOUNDARY_MESSAGE,
    },
  ],
};

// @bike4mind/status-ui is a React package that both the status site and the app's /status route bundle,
// so it must not reach into app code, server code or the app's UI library; it reads shared types and
// helpers from the dependency-free `@bike4mind/common/status` entry only.
const STATUS_UI_BOUNDARY_MESSAGE =
  '@bike4mind/status-ui must not import app code, server code, Next.js or MUI. Pass what it needs in ' +
  'as props, and import shared helpers from @bike4mind/common/status.';
const STATUS_UI_BOUNDARY = {
  paths: [
    { name: 'next', message: STATUS_UI_BOUNDARY_MESSAGE },
    { name: '@bike4mind/common', message: STATUS_UI_BOUNDARY_MESSAGE },
  ],
  patterns: [
    {
      group: [
        '**/apps/**',
        '@server',
        '@client',
        '@pages',
        '@public',
        '@/*',
        '@workers',
        '@bike4mind/client',
        '@bike4mind/workers',
        '@bike4mind/server-utils',
        '@bike4mind/database',
        'next/*',
        '@mui/*',
        '@emotion/*',
      ],
      message: STATUS_UI_BOUNDARY_MESSAGE,
    },
  ],
};

// Local rules, served as one plugin. `--cache` keys results on the plugin's name@version, not on
// the rule source, so the version is a hash of that source - editing a rule invalidates the cache.
const localRuleSources = [
  './eslint-rules/no-raw-entity-response.mjs',
  './eslint-rules/no-raw-admin-joy.mjs',
  './eslint-rules/no-content-in-log-message.mjs',
  './eslint-rules/no-workers-server-bridge.mjs',
  './eslint-rules/no-direct-decrypt-secret.mjs',
  './eslint-rules/require-update-validators.mjs',
];
const localRulesPlugin = {
  meta: {
    name: 'b4m-local-rules',
    version: createHash('sha256')
      .update(localRuleSources.map(source => readFileSync(new URL(source, import.meta.url))).join('\n'))
      .digest('hex')
      .slice(0, 12),
  },
  rules: {
    'no-raw-entity-response': noRawEntityResponse,
    'no-raw-admin-joy': noRawAdminJoy,
    'no-content-in-log-message': noContentInLogMessage,
    'no-workers-server-bridge': noWorkersServerBridge,
    'no-direct-decrypt-secret': noDirectDecryptSecret,
    'require-update-validators': requireUpdateValidators,
  },
};

export default defineConfig([
  // Global ignores (replaces .eslintignore)
  globalIgnores([
    '**/node_modules/**',
    '**/.next/**',
    '**/.open-next/**',
    '**/dist/**',
    '**/build/**',
    '**/.sst/**',
    '**/sst-env.d.ts',
    'apps/client/public/**',
    // Vendored third-party bundle shipped inside the iOS app.
    'apps/ios/Bike4Mind/Resources/Artifacts/**',
    // Vendored third-party bundle served to the Android artifact WebView; not ours to lint.
    'apps/android/app/src/main/assets/**',
    // electron-vite's build output; 'dist'/'build' above do not cover it.
    'apps/desktop/out/**',
    // Vendored third-party script served to the Desktop artifact frame.
    'apps/desktop/vendor/**',
    'packages/sdk/src/generated/**',
    'apps/client/next.config.js',
    'apps/client/next-i18next.config.js',
    'apps/client/test-csp.js',
    'docs-site/**',
    'commitlint.config.js',
  ]),

  // Base ESLint recommended rules for all JS/TS files
  eslint.configs.recommended,

  // Global rules for ALL files (js, jsx, ts, tsx, mjs, cjs, etc.)
  {
    rules: {
      'no-const-assign': 'off',
      'no-empty': [
        'error',
        {
          allowEmptyCatch: true,
        },
      ],
      'no-extra-boolean-cast': 'off',
      'no-fallthrough': [
        'error',
        {
          allowEmptyCase: true,
        },
      ],
      'no-prototype-builtins': 'warn',
      'no-useless-escape': 'off',
    },
  },

  // CommonJS files (legacy configs, scripts, etc.)
  {
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        module: 'readonly',
        require: 'readonly',
        exports: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        setTimeout: 'readonly',
        AbortSignal: 'readonly',
      },
    },
  },

  {
    // Inlined into the Desktop artifact frame and run there as classic scripts; the bundle's
    // bootstrap supplies the names after the browser's own.
    files: ['apps/desktop/src/main/chat/artifacts/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: {
        window: 'readonly',
        Event: 'readonly',
        React: 'readonly',
        useState: 'readonly',
        useEffect: 'readonly',
        require: 'readonly',
        CHART_CONFIG: 'readonly',
      },
    },
    rules: {
      'no-unused-vars': ['error', { varsIgnorePattern: '^__DEFAULT_EXPORT__$', caughtErrorsIgnorePattern: '^_' }],
    },
  },

  // Node.js ESM scripts
  {
    files: ['scripts/**/*.mjs', '**/*.mjs'],
    languageOptions: {
      sourceType: 'module',
      globals: {
        process: 'readonly',
        console: 'readonly',
        fetch: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        TextDecoder: 'readonly',
        TextEncoder: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        Blob: 'readonly',
        FormData: 'readonly',
        WebSocket: 'readonly',
      },
    },
  },

  // TypeScript configuration for all .ts/.tsx files, plus the .mts/.cts of apps/client and
  // packages/server-utils, which their boundary blocks below opt into linting.
  ...tseslint.configs.recommended.map(config => ({
    ...config,
    files: ['**/*.ts', '**/*.tsx', 'apps/client/**/*.{mts,cts}', 'packages/server-utils/**/*.{mts,cts}'],
  })),

  {
    files: ['apps/client/app/components/admin/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}'],
    ignores: ['apps/client/app/components/admin/shared/**'],
    plugins: { b4m: localRulesPlugin },
    rules: { 'b4m/no-raw-admin-joy': 'error' },
  },
  // TypeScript custom rules
  {
    files: ['**/*.ts', '**/*.tsx', 'apps/client/**/*.{mts,cts}', 'packages/server-utils/**/*.{mts,cts}'],
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          ignoreRestSiblings: true,
          destructuredArrayIgnorePattern: '^_',
          argsIgnorePattern: '^_',
          args: 'none',
          caughtErrors: 'none',
        },
      ],
      '@typescript-eslint/triple-slash-reference': [
        'error',
        {
          path: 'always',
          types: 'prefer-import',
          lib: 'always',
        },
      ],
      '@typescript-eslint/ban-ts-comment': [
        'warn',
        {
          'ts-ignore': 'allow-with-description',
        },
      ],
      // Allow {} type (replaces the deprecated ban-types rule)
      '@typescript-eslint/no-empty-object-type': [
        'error',
        {
          allowObjectTypes: 'always',
          allowInterfaces: 'always',
        },
      ],
    },
  },

  // Next.js / React configuration for apps/client
  {
    files: ['apps/client/**/*.{js,jsx,ts,tsx}'],
    plugins: {
      '@next/next': nextPlugin,
      react: reactPlugin,
      'react-hooks': reactHooksPlugin,
    },
    settings: {
      react: {
        version: 'detect',
      },
    },
    rules: {
      // Next.js rules
      ...nextPlugin.configs.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      '@next/next/no-img-element': 'off',
      '@next/next/no-html-link-for-pages': ['error', 'apps/client/pages'],

      // React rules
      ...reactPlugin.configs.recommended.rules,
      'react/react-in-jsx-scope': 'off',
      'react/prop-types': 'off',

      // React Hooks rules
      ...reactHooksPlugin.configs.recommended.rules,
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/error-boundaries': 'error',
      'react-hooks/preserve-manual-memoization': 'error',

      // Restrict Next.js router imports (use Tanstack Router instead) + B4Mv3 facade guards +
      // the apps/workers import boundary. b4mv3RestrictedPaths are spread here so apps/client/**
      // (excluded from the B4Mv3 block below) still gets error-severity coverage for all
      // non-server client files.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...b4mv3RestrictedPaths,
            ...noHeavyBarrelImportsInClient,
            ...noRelayImports.paths,
            {
              name: 'next/router',
              message:
                'Use routing/navigation hooks from @tanstack/react-router instead of Next.js router hooks. We now use Tanstack Router for SPA routing.',
            },
            {
              name: 'next/navigation',
              message:
                'Use routing/navigation hooks from @tanstack/react-router instead of Next.js router hooks. We now use Tanstack Router for SPA routing.',
            },
          ],
          patterns: [...b4mv3RestrictedPatterns, ...noWorkersImportInClient, ...noRelayImports.patterns],
        },
      ],
    },
  },

  // b4m-core/common - restrict database imports
  {
    files: ['b4m-core/common/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@bike4mind/database',
              message:
                'Database imports are restricted in the common package to prevent database configuration leakage.',
            },
            {
              name: 'mongoose',
              message:
                'Database imports are restricted in the common package to prevent database configuration leakage.',
            },
          ],
        },
      ],
    },
  },

  // b4m-core/services - restrict database imports
  {
    files: ['b4m-core/services/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@bike4mind/database',
              message:
                'Database imports are restricted in the services package to prevent database configuration leakage.',
            },
            {
              name: '../../database/src',
              message:
                'Database imports are restricted in the services package to prevent database configuration leakage.',
            },
          ],
        },
      ],
    },
  },

  // Overwatch dependency firewall — prevent non-overwatch code from importing overwatch internals
  // External code should only import from server/overwatch/index.ts barrel
  {
    files: ['apps/client/server/**/*.ts'],
    ignores: ['apps/client/server/overwatch/**'],
    rules: {
      // Overwatch barrel restriction + B4Mv3 facade guards + the apps/workers import boundary.
      // This block is last-rule-wins for apps/client/server/**, so it must carry b4mv3 restrictions
      // that the Next.js block above would otherwise cover for non-server files. (apps/workers
      // itself is NOT added to this block's `files` - it gets its own block below, which also
      // needs a UI-import ban that would wrongly flag apps/client/server files, e.g. its legitimate
      // `next` API-route-type imports.)
      'no-restricted-imports': [
        'error',
        {
          paths: [...b4mv3RestrictedPaths, ...noHeavyBarrelImportsInClient, ...noRelayImports.paths],
          patterns: [
            {
              group: ['**/overwatch/services/*', '**/overwatch/types'],
              message: 'Import from @server/overwatch barrel (index.ts) only — do not reach into Overwatch internals.',
            },
            ...b4mv3RestrictedPatterns,
            ...noWorkersImportInClient,
            ...noRelayImports.patterns,
          ],
        },
      ],
    },
  },

  // The apps/workers import boundary for apps/client config and script files, which neither block
  // above matches (see noWorkersImportInClient). No other block sets no-restricted-imports for
  // these extensions, so last-rule-wins drops nothing here. The rule sees ESM imports only, not a
  // CommonJS require().
  {
    files: ['apps/client/**/*.{mjs,mts,cjs,cts}'],
    rules: {
      'no-restricted-imports': [
        'error',
        { paths: noRelayImports.paths, patterns: [...noWorkersImportInClient, ...noRelayImports.patterns] },
      ],
    },
  },

  // b4m-core/utils - restrict database imports
  {
    files: ['b4m-core/utils/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@bike4mind/database',
              message:
                'Database imports are restricted in the utils package to prevent database configuration leakage.',
            },
            {
              name: 'mongoose',
              message:
                'Database imports are restricted in the utils package to prevent database configuration leakage.',
            },
          ],
        },
      ],
    },
  },

  // React Hooks rules for premium packages (react-hooks plugin is registered under apps/client/**
  // above, but packages/premium/** also contains React components with eslint-disable-next-line
  // react-hooks/... comments — register the plugin here so the rule is known and the disable
  // comments are treated as valid suppressions rather than unknown-rule errors).
  {
    files: ['packages/premium/**/*.{ts,tsx}'],
    plugins: {
      react: reactPlugin,
      'react-hooks': reactHooksPlugin,
    },
    rules: {
      ...reactHooksPlugin.configs.recommended.rules,
      'react-hooks/set-state-in-effect': 'warn',
    },
  },

  // B4Mv3 Track 1 — deprecated facade imports are now errors (transition window closed, #7850).
  // apps/client/** is excluded here because the Next.js block and Overwatch block above spread
  // b4mv3RestrictedPaths/Patterns directly — flat-config last-rule-wins means only the last
  // matching no-restricted-imports rule applies per file. apps/workers/** is excluded for the same
  // reason: the apps/workers block below carries its own copy of these restrictions alongside the
  // Overwatch barrel + UI-import ban.
  {
    files: ['apps/**/*.{ts,tsx}', 'b4m-core/**/*.{ts,tsx}', 'packages/**/*.{ts,tsx}'],
    ignores: ['apps/client/**', 'apps/workers/**', 'b4m-core/utils/**', 'b4m-core/services/**', 'b4m-core/common/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...b4mv3RestrictedPaths],
          patterns: [...b4mv3RestrictedPatterns],
        },
      ],
    },
  },

  // apps/workers - the moved apps/workers/src/{events,selfhost,cron} files came from apps/client/server,
  // so they keep the same enforcement it had there: the Overwatch barrel restriction and B4Mv3
  // facade guards (mirrored from the apps/client/server block above rather than sharing its `files`
  // glob - apps/client/server legitimately imports `next` for API route types, so folding the
  // UI-import ban below into that shared block would wrongly flag those files too). Also bans
  // importing apps/client's UI layer - see noUiImportsInWorkers above.
  {
    files: ['apps/workers/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...b4mv3RestrictedPaths, ...noUiImportsInWorkers.paths, ...noRelayImports.paths],
          patterns: [
            {
              group: ['**/overwatch/services/*', '**/overwatch/types'],
              message: 'Import from @server/overwatch barrel (index.ts) only - do not reach into Overwatch internals.',
            },
            ...b4mv3RestrictedPatterns,
            ...noUiImportsInWorkers.patterns,
            ...noRelayImports.patterns,
          ],
        },
      ],
    },
  },

  // apps/desktop/src/host - the agent runtime that a headless remote host also runs, where there is
  // no Electron to load. It may import apps/desktop/src/main/chat, so this catches a direct import
  // only; HostRuntime.electronFree.test.ts catches one that arrives through a dependency. Repeats
  // the B4Mv3 facade guards from the apps/** block above (no-restricted-imports is last-rule-wins).
  {
    files: ['apps/desktop/src/host/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...b4mv3RestrictedPaths,
            {
              name: 'electron',
              message:
                'src/host runs headless on remote machines. Take the capability through a port in src/host/ports.ts instead.',
            },
          ],
          patterns: [
            ...b4mv3RestrictedPatterns,
            {
              group: ['electron/*'],
              message:
                'src/host runs headless on remote machines. Take the capability through a port in src/host/ports.ts instead.',
            },
          ],
        },
      ],
    },
  },

  // Freezes the interim @server/* bridge into apps/client: existing uses are baselined in
  // eslint-suppressions.json, so only new ones fail. Tests are included because vi.mock needs the alias too.
  {
    files: ['apps/workers/**/*.ts', 'apps/workers/src/**/*.{mts,cts}'],
    plugins: { b4m: localRulesPlugin },
    rules: { 'b4m/no-workers-server-bridge': 'error' },
  },

  // packages/server-utils - the server code apps/client and apps/workers share. Both apps depend on
  // it, so it must never reach back into either app (by path or through their tsconfig aliases) or
  // pull in UI code. Comes after the generic b4m-core/packages block above and so replaces it
  // (last-rule-wins), which is why it repeats the B4Mv3 restrictions.
  {
    files: ['packages/server-utils/**/*.{ts,tsx,mts,cts,js,mjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            ...b4mv3RestrictedPaths,
            ...noHeavyBarrelImportsInClient,
            ...SERVER_UTILS_BOUNDARY.paths,
            ...noRelayImports.paths,
          ],
          patterns: [...b4mv3RestrictedPatterns, ...SERVER_UTILS_BOUNDARY.patterns, ...noRelayImports.patterns],
        },
      ],
    },
  },

  // packages/status-ui - the public status renderer. Same last-rule-wins reasoning as the block above.
  {
    files: ['packages/status-ui/**/*.{ts,tsx,mts,cts,js,mjs}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [...b4mv3RestrictedPaths, ...noHeavyBarrelImportsInClient, ...STATUS_UI_BOUNDARY.paths],
          patterns: [...b4mv3RestrictedPatterns, ...STATUS_UI_BOUNDARY.patterns],
        },
      ],
    },
  },

  // Server code logs through the structured Logger (redaction + metadata), never console.* directly;
  // see b4m-core/observability. Its own rule id, so the no-restricted-imports blocks above are untouched.
  // server-utils/src/bootstrap patches console by design, so it is exempt.
  {
    files: ['packages/server-utils/src/**/*.{ts,tsx,mts,cts}'],
    ignores: [
      '**/*.{test,spec}.{ts,tsx}',
      '**/__tests__/**',
      '**/__test__/**',
      'packages/server-utils/src/bootstrap/**',
    ],
    rules: { 'no-console': 'error' },
  },

  {
    files: ['apps/workers/src/**/*.{ts,mts,cts}'],
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/__tests__/**', '**/__test__/**'],
    rules: { 'no-console': 'error' },
  },

  // API routes log through req.logger (or a module Logger), same rationale as the server-utils block above.
  {
    files: ['apps/client/pages/api/**/*.{ts,tsx}'],
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/__tests__/**', '**/__test__/**'],
    rules: { 'no-console': 'error' },
  },

  // The stdio MCP servers use stdout as the JSON-RPC channel, so log through shared/stderrLog instead.
  {
    files: ['b4m-core/mcp/src/**/*.{ts,mts,cts}'],
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/__tests__/**', '**/__test__/**', '**/__fixtures__/**'],
    rules: { 'no-console': 'error' },
  },

  // apps/client/server is covered too. server/scripts and the tutorials apply CLI print for a person at a
  // terminal by design, and *.integration.ts files are run by hand, so those stay on console.
  {
    files: ['apps/client/server/**/*.{ts,tsx}'],
    ignores: [
      '**/*.{test,spec}.{ts,tsx}',
      '**/__tests__/**',
      '**/__test__/**',
      'apps/client/server/scripts/**',
      'apps/client/server/tutorials/apply/cli.ts',
      '**/*.integration.ts',
    ],
    rules: { 'no-console': 'error' },
  },

  // Core server packages log through the Logger too (same rationale as the server-utils block above).
  // CORE_NO_CONSOLE_EXEMPT_SCRIPTS are CLI scripts run with tsx whose stdout is their output.
  {
    files: CORE_NO_CONSOLE_SRC,
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/__tests__/**', '**/__test__/**', ...CORE_NO_CONSOLE_EXEMPT_SCRIPTS],
    rules: { 'no-console': 'error' },
  },

  // #9627 — ban filesystem tree-walking in test files anywhere under apps/client/pages/**. Uses
  // no-restricted-syntax (a different rule id than no-restricted-imports), so the apps/client
  // Next.js block's import restrictions still apply to these files unchanged. See
  // noTreeWalkInPagesTests above for the over-tracing rationale and coverage notes.
  {
    files: ['apps/client/pages/**/*.{test,spec}.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', ...noTreeWalkInPagesTests],
    },
  },

  // Ban window.open, dead Material UI palette tokens and crypto.randomUUID in the SPA's UI code - see
  // noWindowOpenInClientUi, noDeadPaletteTokens and noRandomUUIDAccess above. Flat-config last-rule-wins
  // means a second block declaring no-restricted-syntax for these files would replace this one, so new
  // SPA selectors go into spaRestrictedSyntax. The glob is disjoint from the pages-tests block above.
  {
    files: ['apps/client/app/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', ...spaRestrictedSyntax, ...noRandomUUIDAccess],
      // Catches the bare `open(url)` form the selectors above cannot safely match. Scope-aware,
      // so a local/parameter named `open` is untouched.
      'no-restricted-globals': ['error', { name: 'open', message: WINDOW_OPEN_MESSAGE }],
    },
  },
  // Tests may stub crypto.randomUUID; the serwist route runs in Node at build time.
  {
    files: [
      'apps/client/app/**/*.{test,spec}.{ts,tsx}',
      'apps/client/app/**/__tests__/**',
      'apps/client/app/serwist/**',
    ],
    rules: { 'no-restricted-syntax': ['error', ...spaRestrictedSyntax] },
  },
  {
    files: ['apps/client/lib/**/*.{ts,tsx}'],
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/__tests__/**'],
    rules: { 'no-restricted-syntax': ['error', ...noRandomUUIDAccess] },
  },
  {
    files: ['b4m-core/common/src/**/*.{ts,tsx}'],
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/__tests__/**', 'b4m-core/common/src/utils/randomUuid.ts'],
    rules: { 'no-restricted-syntax': ['error', ...noRandomUUIDAccess] },
  },

  // RFC #483 Phase 2 - an API route must not send a raw entity document; see
  // eslint-rules/no-raw-entity-response.mjs. The rule needs type information, so typed linting is
  // switched on for this glob only (it is the one rule here that pays for a TS program). Call sites
  // that predate the rule are baselined in eslint-suppressions.json as a per-file count; fixing one
  // makes the count stale, which fails lint until `pnpm exec eslint --prune-suppressions` is run.
  // Prune after deleting or renaming a baselined route too - an entry for a missing file never errors.
  // Results depend on the built core types (`pnpm turbo:core:build`; the rule throws if they are absent
  // and is only as current as the local dist), and `--cache` keys on the linted file, not the types it
  // imports, so a cached local run can miss a core-only change. CI lints uncached and is authoritative.
  {
    files: ['apps/client/pages/api/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}', '**/__tests__/**'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      b4m: localRulesPlugin,
    },
    rules: {
      'b4m/no-raw-entity-response': 'error',
    },
  },

  // Syntax-only: these database method names also cover native-driver writes, which need a
  // reasoned opt-out. Existing production calls are frozen by per-file bulk suppressions.
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}', 'apps/client/**/*.{mts,cts}', 'packages/server-utils/**/*.{mts,cts}'],
    ignores: ['**/*.{test,spec}.{ts,tsx,js,mjs}', '**/__tests__/**', '**/__test__/**'],
    plugins: { b4m: localRulesPlugin },
    rules: { 'b4m/require-update-validators': 'error' },
  },

  // Stored secrets are read through the helpers that try the current key and then the previous one;
  // see eslint-rules/no-direct-decrypt-secret.mjs. Exempt: those helpers, and the re-encrypt commands,
  // which must address each key on its own.
  {
    // The .mts/.cts globs match the ones other blocks already lint; a wider glob would pull
    // otherwise unlinted config and declaration files into the run.
    files: [
      '{apps,b4m-core,packages}/**/*.{ts,tsx}',
      'apps/client/**/*.{mts,cts}',
      'apps/workers/src/**/*.{mts,cts}',
      'packages/server-utils/**/*.{mts,cts}',
    ],
    ignores: [
      '**/*.{test,spec}.{ts,tsx}',
      '**/__tests__/**',
      '**/__test__/**',
      'b4m-core/utils/src/security/secretsAtRest.ts',
      'packages/server-utils/src/security/tokenEncryption.ts',
      'packages/server-utils/src/security/secretEncryption.ts',
      'packages/scripts/migrate/encrypt-admin-settings-and-apikeys.ts',
      'packages/scripts/migrate/encrypt-tokens-at-rest.ts',
    ],
    plugins: { b4m: localRulesPlugin },
    rules: { 'b4m/no-direct-decrypt-secret': 'error' },
  },

  // Server log lines stay free of prompts, queries and model output; see eslint-rules/no-content-in-log-message.mjs.
  {
    files: [
      'apps/client/pages/api/**/*.{ts,tsx}',
      'apps/client/server/**/*.ts',
      'apps/workers/src/**/*.ts',
      'b4m-core/*/src/**/*.ts',
      'packages/server-utils/src/**/*.ts',
    ],
    ignores: ['**/*.{test,spec}.{ts,tsx}', '**/__tests__/**', '**/__test__/**'],
    plugins: { b4m: localRulesPlugin },
    rules: { 'b4m/no-content-in-log-message': 'error' },
  },
]);
