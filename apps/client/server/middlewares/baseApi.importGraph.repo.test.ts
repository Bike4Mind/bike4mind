import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Every API route loads baseApi.ts, so its import graph is the floor of every cold start. Walks value
 * imports and top-level require()/import() calls through local files, the client aliases,
 * @bike4mind/server-utils and the b4m-core packages (source), and pins what must stay out of them.
 * @bike4mind/database is not followed: its models still load the utils root, so these checks cover
 * only the code outside that package.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLIENT = path.join(REPO_ROOT, 'apps/client');
const CORE = path.join(REPO_ROOT, 'b4m-core');

// Mirrors the `paths` in apps/client/tsconfig.json.
const CLIENT_ALIASES: Array<[string, string]> = [
  ['@server/', 'server/'],
  ['@pages/', 'pages/'],
  ['@client/', ''],
  ['@/', ''],
];

// Roots whose barrels are the cost being kept off the shared path; a subpath of either is fine.
const FORBIDDEN_ROOTS = ['@bike4mind/services', '@bike4mind/utils'];

// Sign-in strategies other than passport-jwt; they belong to the /api/auth routes alone.
const FORBIDDEN_PACKAGES = [
  'passport-google-oauth20',
  'passport-github',
  'passport-oauth2',
  'passport-facebook',
  '@node-saml/passport-saml',
  'openid-client',
  'disposable-domains',
];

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

/** Source file behind a b4m-core subpath export, via its dist target (tsdown keeps the layout). */
function resolveCoreSubpath(pkgDir: string, subpath: string): string {
  const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
    exports?: Record<string, ExportTarget>;
  };
  const target = exportTargetPath(manifest.exports?.[`./${subpath}`]);
  const fromDist = target?.replace(/^\.\/dist\//, 'src/').replace(/\.(mjs|cjs|js)$/, '');
  const resolved =
    (fromDist && resolveFile(path.join(pkgDir, fromDist))) ?? resolveFile(path.join(pkgDir, 'src', subpath));
  if (!resolved) throw new Error(`cannot map ${path.basename(pkgDir)}/${subpath} to a source file`);
  return resolved;
}

type Resolution = { file: string } | { pkg: string } | null;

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
  if (core && fs.existsSync(path.join(CORE, core[1], 'package.json'))) {
    const root = `@bike4mind/${core[1]}`;
    if (!core[2] && FORBIDDEN_ROOTS.includes(root)) return { pkg: root };
    const pkgDir = path.join(CORE, core[1]);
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

type Closure = { files: Map<string, string[]>; packages: Map<string, string[]> };

function walk(entry: string): Closure {
  const start = path.join(REPO_ROOT, entry);
  const files = new Map<string, string[]>([[start, [entry]]]);
  const packages = new Map<string, string[]>();
  const queue = [start];
  while (queue.length) {
    const file = queue.shift() as string;
    const chain = files.get(file) as string[];
    for (const spec of specifiersOf(file)) {
      const resolved = resolveSpecifier(spec, file);
      if (!resolved) continue;
      if ('pkg' in resolved) {
        if (!packages.has(resolved.pkg)) packages.set(resolved.pkg, chain);
        continue;
      }
      if (files.has(resolved.file)) continue;
      files.set(resolved.file, [...chain, path.relative(REPO_ROOT, resolved.file)]);
      queue.push(resolved.file);
    }
  }
  return { files, packages };
}

const describeChain = (chain: string[] | undefined) => (chain ? `\n  ${chain.join('\n  -> ')}` : '');

describe('baseApi import graph outside @bike4mind/database', () => {
  const closure = walk('apps/client/server/middlewares/baseApi.ts');

  it('still sees the JWT strategy, so the walk itself is intact', () => {
    expect(closure.files.has(path.join(CLIENT, 'server/auth/auth.ts'))).toBe(true);
    expect(closure.packages.has('passport-jwt')).toBe(true);
    expect(closure.packages.has('@bike4mind/database')).toBe(true);
  });

  it.each(FORBIDDEN_ROOTS)('imports no %s root barrel', root => {
    const chain = closure.packages.get(root);
    expect(chain, `import a subpath instead; the root is reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it.each(FORBIDDEN_PACKAGES)('does not load %s', pkg => {
    const chain = closure.packages.get(pkg);
    expect(chain, `only the /api/auth routes may load it; reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it.each(FORBIDDEN_FILES)('does not load %s', file => {
    const chain = closure.files.get(path.join(REPO_ROOT, file));
    expect(chain, `only the /api/auth routes may load it; reached via:${describeChain(chain)}`).toBeUndefined();
  });

  it('sees the strategies and verifyCallback from passportProviders.ts', () => {
    const providers = walk('apps/client/server/auth/passportProviders.ts');
    expect(providers.packages.has('passport-google-oauth20')).toBe(true);
    expect(providers.packages.has('@node-saml/passport-saml')).toBe(true);
    expect(providers.files.has(path.join(CLIENT, 'server/utils/auth/verifyCallback.ts'))).toBe(true);
  });
});

describe('/api/sessions import graph outside @bike4mind/database', () => {
  const closure = walk('apps/client/pages/api/sessions/index.ts');

  it('still reaches baseApi and the session search', () => {
    expect(closure.files.has(path.join(CLIENT, 'server/middlewares/baseApi.ts'))).toBe(true);
    expect(closure.files.has(path.join(CORE, 'services/src/sessionService/searchOwn.ts'))).toBe(true);
  });

  it('imports no @bike4mind/services root barrel', () => {
    const chain = closure.packages.get('@bike4mind/services');
    expect(chain, `import a subpath instead; the root is reached via:${describeChain(chain)}`).toBeUndefined();
  });
});
