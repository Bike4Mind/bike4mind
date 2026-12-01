/**
 * Pins what the model files load at import time. Every API route of the Next server imports
 * models, so a model that reaches a package root barrel or a provider SDK puts that whole graph
 * on every cold start: before the models moved to narrow subpaths, `@bike4mind/database/auth`
 * alone loaded 18 MB, including openai, @anthropic-ai/sdk, @google/genai and OpenSearch.
 *
 * Follows static value imports only. `import type` is erased, and a dynamic `import()` loads on
 * first use rather than at module load, so neither is an edge here.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const MODELS = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_SRC = path.resolve(MODELS, '..');
const REPO = path.resolve(DATABASE_SRC, '../../..');

const FORBIDDEN_BARRELS = [
  'b4m-core/utils/src/index.ts',
  'b4m-core/llm-adapters/src/index.ts',
  'b4m-core/fab-pipeline/src/index.ts',
  'b4m-core/services/src/index.ts',
];

const FORBIDDEN_PACKAGES = [
  'openai',
  '@anthropic-ai/sdk',
  '@google/genai',
  '@aws-sdk/client-bedrock-runtime',
  'ollama',
  '@opensearch-project/opensearch',
];

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts'];

const resolveFile = (base: string): string | null => {
  const stem = base.replace(/\.(m?js)$/, '');
  const candidates = [
    base,
    ...SOURCE_EXTENSIONS.map(ext => stem + ext),
    ...SOURCE_EXTENSIONS.map(ext => `${stem}/index${ext}`),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
};

type Manifest = { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };

const workspaceDirs = new Map<string, string>();
const manifests: Manifest[] = [];
for (const parent of ['b4m-core', 'packages']) {
  for (const entry of fs.readdirSync(path.join(REPO, parent))) {
    const manifest = path.join(REPO, parent, entry, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8')) as Manifest;
    manifests.push(parsed);
    if (parsed.name) workspaceDirs.set(parsed.name, path.join(REPO, parent, entry));
  }
}
// Consumers import some workspaces under an alias, e.g. `"@bike4mind/services": "workspace:@bike4mind/services-core@*"`.
for (const { dependencies, devDependencies } of manifests) {
  for (const [alias, version] of Object.entries({ ...dependencies, ...devDependencies })) {
    const target = version.match(/^workspace:(@?[^@]+)@/)?.[1];
    const dir = target && workspaceDirs.get(target);
    if (dir && !workspaceDirs.has(alias)) workspaceDirs.set(alias, dir);
  }
}

const exportTarget = (entry: unknown): string | undefined => {
  if (typeof entry === 'string') return entry;
  if (!entry || typeof entry !== 'object') return undefined;
  const conditions = entry as Record<string, unknown>;
  return exportTarget(conditions.import) ?? exportTarget(conditions.default);
};

/** Maps `@bike4mind/<pkg>[/<subpath>]` through the package's exports map to the source file it is built from. */
const resolveWorkspace = (spec: string): string | null => {
  const match = spec.match(/^(@bike4mind\/[^/]+)(?:\/(.+))?$/);
  if (!match) return null;
  const [, name, subpath] = match;
  const dir = workspaceDirs.get(name);
  if (!dir) return null;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
    exports?: Record<string, unknown>;
    main?: string;
  };
  const target = manifest.exports
    ? exportTarget(manifest.exports[subpath ? `./${subpath}` : '.'])
    : subpath
      ? undefined
      : manifest.main;
  if (!target) throw new Error(`${spec}: no export in ${path.relative(REPO, dir)}/package.json`);
  const source = resolveFile(path.join(dir, target.replace(/^\.\/dist\//, 'src/').replace(/\.(d\.)?[cm]?[jt]s$/, '')));
  if (!source) throw new Error(`${spec}: cannot map ${target} back to a source file`);
  return source;
};

const packageName = (spec: string): string => {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
};

const isTypeOnlyImport = (node: ts.ImportDeclaration): boolean => {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  return !!bindings && ts.isNamedImports(bindings) && bindings.elements.every(element => element.isTypeOnly);
};

const valueSpecifiers = (file: string): string[] => {
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false);
  const specs: string[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && !isTypeOnlyImport(statement)) {
      specs.push((statement.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
      specs.push((statement.moduleSpecifier as ts.StringLiteral).text);
    }
  }
  return specs;
};

type Closure = { files: Set<string>; externals: Map<string, string>; trail: (file: string) => string };

const traceFrom = (entries: string[]): Closure => {
  const parent = new Map<string, string | null>(entries.map(entry => [entry, null]));
  const externals = new Map<string, string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.shift() as string;
    if (!SOURCE_EXTENSIONS.some(ext => file.endsWith(ext))) continue;
    for (const spec of valueSpecifiers(file)) {
      const resolved = spec.startsWith('.')
        ? resolveFile(path.resolve(path.dirname(file), spec))
        : resolveWorkspace(spec);
      if (!resolved) {
        if (!spec.startsWith('.') && !spec.startsWith('node:') && !externals.has(packageName(spec))) {
          externals.set(packageName(spec), file);
        }
        continue;
      }
      if (parent.has(resolved)) continue;
      parent.set(resolved, file);
      queue.push(resolved);
    }
  }
  const trail = (file: string): string => {
    const chain: string[] = [];
    for (let at: string | null | undefined = file; at; at = parent.get(at)) chain.unshift(path.relative(REPO, at));
    return chain.join('\n  -> ');
  };
  return { files: new Set(parent.keys()), externals, trail };
};

const modelFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name.startsWith('__') ? [] : modelFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });

// Soft, so one violation does not hide the others behind it (the services barrel also loads utils).
const assertClean = (closure: Closure, label: string) => {
  for (const barrel of FORBIDDEN_BARRELS) {
    const file = path.join(REPO, barrel);
    expect
      .soft(
        closure.files.has(file),
        `${label} must not load the ${barrel} barrel. It now does, via:\n  ${closure.files.has(file) ? closure.trail(file) : ''}\n` +
          'Import the narrow subpath that holds the symbol (add one to the package exports if none exists).'
      )
      .toBe(false);
  }
  for (const pkg of FORBIDDEN_PACKAGES) {
    const importer = closure.externals.get(pkg);
    expect
      .soft(importer, `${label} must not load ${pkg}. It is imported by:\n  ${importer ? closure.trail(importer) : ''}`)
      .toBeUndefined();
  }
};

describe('database model import closure', () => {
  it('keeps @bike4mind/database/auth off the root barrels and provider SDKs', () => {
    const entry = resolveWorkspace('@bike4mind/database/auth') as string;
    expect(path.relative(REPO, entry)).toBe('packages/database/src/models/auth/index.ts');
    assertClean(traceFrom([entry]), '@bike4mind/database/auth');
  });

  it('keeps every model file off the root barrels and provider SDKs', () => {
    const files = modelFiles(MODELS);
    expect(files.length).toBeGreaterThan(250);
    assertClean(traceFrom(files), 'packages/database/src/models');
  });

  it('still sees the barrel and SDKs from the package root', () => {
    // Guards the guard: the root reaches llm-adapters through connectDB's price-catalog bootstrap,
    // so a walk that stopped resolving workspace packages would fail here instead of passing above.
    const closure = traceFrom([path.join(DATABASE_SRC, 'index.ts')]);
    expect(closure.files.has(path.join(REPO, 'b4m-core/llm-adapters/src/index.ts'))).toBe(true);
    expect(closure.externals.has('openai')).toBe(true);
  });

  it.each(FORBIDDEN_BARRELS)('resolves %s from the specifier consumers import', barrel => {
    const spec = `@bike4mind/${barrel.split('/')[1]}`;
    expect(resolveWorkspace(spec), spec).toBe(path.join(REPO, barrel));
  });
});
