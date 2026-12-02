import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** The data-subject registry imports the generated file statically, so it must exist (empty) with nothing mounted. */

const REAL_SCRIPT = join(__dirname, '../scripts/generate-premium-glue.mjs');
const GENERATED = 'packages/server-utils/src/premium-generated/premiumDataSubjectRegistry.generated.ts';

let sandbox: string;
let script: string;
let clientRoot: string;

// The generator imports an overlay's declared export by relative path, so give each subpath the
// contributions name an `exports` entry pointing at src/<subpath>.ts.
function declaredExports(name: string, contributions: Record<string, unknown>) {
  const specifiers = Object.values(contributions).flatMap(value =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.values(value) : [value]
  );
  return Object.fromEntries(
    specifiers
      .filter((s): s is string => typeof s === 'string' && s.startsWith(`${name}/`))
      .map(s => [`.${s.slice(name.length)}`, `./src${s.slice(name.length)}.ts`])
  );
}

// Hydrates the overlay under packages/premium AND links it from apps/client's node_modules, the
// way a pnpm workspace link would, so the bare-specifier glue treats it as resolvable. A null
// contributions writes a package.json without b4mContributions.
function writeOverlay(dir: string, contributions: Record<string, unknown> | null) {
  const name = `@bike4mind/premium-${dir}`;
  const overlayDir = join(sandbox, 'packages/premium', dir);
  mkdirSync(overlayDir, { recursive: true });
  writeFileSync(
    join(overlayDir, 'package.json'),
    JSON.stringify(
      contributions
        ? { name, exports: declaredExports(name, contributions), b4mContributions: contributions }
        : { name }
    )
  );
  const linkDir = join(clientRoot, 'node_modules', name);
  mkdirSync(linkDir, { recursive: true });
  writeFileSync(join(linkDir, 'package.json'), JSON.stringify({ name }));
}

function runCodegen(ci = '') {
  // CI is off unless a test asks for it: the script hard-fails a hydrated-but-unlinked tree when CI === 'true'.
  return spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, CI: ci } });
}

function writeSource(dir: string, file: string, source: string) {
  const path = join(sandbox, 'packages/premium', dir, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

const MODEL_SOURCE = `import { mongoose } from '@bike4mind/database';
export const Widget = mongoose.model<{ name: string }>('Widget', new mongoose.Schema({ name: String }));
`;

function generate() {
  const result = runCodegen();
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(sandbox, GENERATED), 'utf8');
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'b4m-datasubject-test-'));
  clientRoot = join(sandbox, 'apps/client');
  script = join(clientRoot, 'scripts/generate-premium-glue.mjs');
  mkdirSync(join(clientRoot, 'scripts'), { recursive: true });
  cpSync(REAL_SCRIPT, script);
});

afterAll(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(join(sandbox, 'packages/premium'), { recursive: true, force: true });
  rmSync(join(clientRoot, 'node_modules'), { recursive: true, force: true });
});

describe('premium data subject registry', () => {
  it('emits the empty typed form when no overlay contributes', () => {
    const out = generate();
    expect(out).toContain(
      `import type { ContributedDataHolderRegistry, ContributedStoragePrefix } from '../dataSubject/types';`
    );
    expect(out).toContain('premiumDataSubjectRegistries: readonly ContributedDataHolderRegistry[] = [];');
    expect(out).toContain('premiumDataSubjectStoragePrefixes: readonly (readonly ContributedStoragePrefix[])[] = [];');
  });

  it('imports storage prefixes only from overlays that declare them, even from the registry module', () => {
    writeOverlay('alpha', {
      dataSubjectRegistryExport: '@bike4mind/premium-alpha/data-subject',
      dataSubjectStoragePrefixesExport: '@bike4mind/premium-alpha/data-subject',
    });
    writeOverlay('beta', { dataSubjectRegistryExport: '@bike4mind/premium-beta/data-subject' });
    const out = generate();
    expect(out).toContain(
      `import { dataSubjectStoragePrefixes as prefixes0 } from '../../../premium/alpha/src/data-subject';`
    );
    expect(out).toContain(
      'premiumDataSubjectStoragePrefixes: readonly (readonly ContributedStoragePrefix[])[] = [\n  prefixes0\n];'
    );
    expect(out).not.toContain(`import { dataSubjectStoragePrefixes as prefixes1 }`);
    expect(out).toContain('= [\n  registry0,\n  registry1\n];');
  });

  it('imports each contributing overlay module and keeps one entry per package', () => {
    writeOverlay('alpha', { dataSubjectRegistryExport: '@bike4mind/premium-alpha/data-subject' });
    writeOverlay('beta', { dataSubjectRegistryExport: '@bike4mind/premium-beta/data-subject' });
    writeOverlay('gamma', {});
    const out = generate();
    expect(out).toContain(
      `import { dataSubjectRegistry as registry0 } from '../../../premium/alpha/src/data-subject';`
    );
    expect(out).toContain(`import { dataSubjectRegistry as registry1 } from '../../../premium/beta/src/data-subject';`);
    expect(out).toContain('= [\n  registry0,\n  registry1\n];');
    expect(out).not.toContain('gamma');
  });

  it('lists the model names an overlay source registers, contributing or not', () => {
    writeOverlay('alpha', { dataSubjectRegistryExport: '@bike4mind/premium-alpha/data-subject' });
    writeOverlay('gamma', {});
    const write = (dir: string, file: string, source: string) => {
      mkdirSync(join(sandbox, 'packages/premium', dir, 'src', ...file.split('/').slice(0, -1)), { recursive: true });
      writeFileSync(join(sandbox, 'packages/premium', dir, 'src', file), source);
    };
    write('alpha', 'models/Note.ts', "export const Note = mongoose.model<INote>('AlphaNote', schema);\n");
    write(
      'gamma',
      'models/Log.ts',
      "export const Log =\n  mongoose.models.GammaLog ||\n  mongoose.model(\n    'GammaLog',\n    s\n  );\n"
    );
    write('gamma', 'models/Seen.ts', "const ModelName = 'GammaSeen';\nmongoose.model<ISeen>(ModelName, schema);\n");
    write('gamma', 'models/Log.test.ts', "mongoose.model('GammaTestOnly', s);\n");
    write('gamma', 'models/Old.ts', "// mongoose.model('GammaCommented', s);\n/* model('GammaBlock', s) */\n");
    const out = generate();
    expect(out).toContain('premiumDeclaredModelNames: readonly string[] = ["AlphaNote","GammaLog","GammaSeen"];');
  });

  it('reads only mongoose registrations under src/ and warns on a name it cannot read', () => {
    writeOverlay('alpha', {});
    const write = (file: string, source: string) => {
      const path = join(sandbox, 'packages/premium/alpha', file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
    };
    write(
      'src/models/Imported.ts',
      "import { Schema, model } from 'mongoose';\nmodel<IImported>('AlphaImported', schema);\n"
    );
    write('src/models/Hidden.ts', "app.use('/api/*', h);\nmongoose.model('AlphaHidden', s);\n/** doc */\n");
    write('src/llm.ts', "provider.model('AlphaLlm');\nconst reply = model(ctx, turns);\n");
    write('src/help.ts', `const help = "call mongoose.model('AlphaInString', schema)";\n`);
    write('src/models/Typed.ts', "const NAME: string = 'AlphaTyped';\nmongoose.model(NAME, s);\n");
    write('scripts/seed.ts', "mongoose.model('AlphaSeedOnly', s);\n");
    write('.worktrees/old/src/Old.ts', "mongoose.model('AlphaOldBranch', s);\n");
    const result = runCodegen();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(sandbox, GENERATED), 'utf8')).toContain(
      'premiumDeclaredModelNames: readonly string[] = ["AlphaHidden","AlphaImported"];'
    );
    expect(result.stderr).toMatch(/cannot read the model name .* alpha\/src\/models\/Typed\.ts/);
    expect(result.stderr).not.toContain('llm.ts');
  });

  it('emits an empty declared model list when no overlay is mounted', () => {
    expect(generate()).toContain('premiumDeclaredModelNames: readonly string[] = [];');
  });

  it('rejects a specifier that is not a module path', () => {
    writeOverlay('alpha', { dataSubjectRegistryExport: "x'; process.exit(1); '" });
    const result = runCodegen();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/dataSubjectRegistryExport/);
  });
});

describe('overlay mongoose models outside the data subject registry', () => {
  it('fails CI codegen when an overlay registers models without declaring the export', () => {
    writeOverlay('alpha', {});
    writeSource('alpha', 'src/server/models/WidgetModel.ts', MODEL_SOURCE);
    const result = runCodegen('true');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/"@bike4mind\/premium-alpha" registers mongoose models .*dataSubjectRegistryExport/);
  });

  it.each([
    [
      'a bare model call with generics and an identifier name',
      `import { model, Schema } from 'mongoose';\nconst MODEL_NAME = 'Widget';\nexport const Widget = model<IWidget>(MODEL_NAME, new Schema({}));\n`,
    ],
    [
      'mongoose.model with generics and identifier arguments',
      `import { mongoose } from '@bike4mind/database';\nexport const Widget =\n  mongoose.models.Widget || mongoose.model<IWidget>(WidgetName, WidgetSchema);\n`,
    ],
    [
      'a connection.model call',
      `import { getConnection } from './db';\nconst connection = getConnection();\nexport const Widget = connection.model('Widget', widgetSchema);\n`,
    ],
  ])('fails CI codegen for %s', (_shape, source) => {
    writeOverlay('alpha', {});
    writeSource('alpha', 'src/server/models/WidgetModel.ts', source);
    const result = runCodegen('true');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/"@bike4mind\/premium-alpha" registers mongoose models/);
  });

  it('fails CI codegen for a linked overlay that declares no b4mContributions at all', () => {
    writeOverlay('alpha', null);
    writeSource('alpha', 'src/WidgetModel.ts', MODEL_SOURCE);
    const result = runCodegen('true');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/"@bike4mind\/premium-alpha" registers mongoose models/);
  });

  it('warns without failing outside CI', () => {
    writeOverlay('alpha', {});
    writeSource(
      'alpha',
      'src/WidgetModel.ts',
      `import { model, Schema } from 'mongoose';\nmodel('Widget', new Schema({}));\n`
    );
    const result = runCodegen();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/registers mongoose models/);
  });

  it('accepts an overlay that declares the export, and ignores models registered only in tests', () => {
    writeOverlay('alpha', { dataSubjectRegistryExport: '@bike4mind/premium-alpha/data-subject' });
    writeSource('alpha', 'src/server/models/WidgetModel.ts', MODEL_SOURCE);
    writeOverlay('beta', {});
    writeSource('beta', 'src/widget.test.ts', MODEL_SOURCE);
    writeSource('beta', 'src/__tests__/fixture.ts', MODEL_SOURCE);
    writeSource(
      'beta',
      'src/lookup.ts',
      `import { mongoose } from '@bike4mind/database';\nmongoose.model('Widget');\n`
    );
    const result = runCodegen('true');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toMatch(/registers mongoose models/);
  });

  it.each([
    'src/__test__/widget.ts',
    'test/widget.ts',
    'tests/widget.ts',
    'src/__mocks__/widget.ts',
    'fixtures/widget.ts',
    'src/widget.d.mts',
  ])('ignores a model registered only in %s', file => {
    writeOverlay('alpha', {});
    writeSource('alpha', file, MODEL_SOURCE);
    const result = runCodegen('true');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toMatch(/registers mongoose models/);
  });

  it.each([
    ['a line comment', `import { mongoose } from 'mongoose';\n// mongoose.model('Widget', schema) lives elsewhere\n`],
    ['a block comment', `import { Schema } from 'mongoose';\n/**\n * model(name, schema) on a connection\n */\n`],
  ])('ignores a model call that only appears in %s', (_kind, source) => {
    writeOverlay('alpha', {});
    writeSource('alpha', 'src/widget.ts', source);
    const result = runCodegen('true');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toMatch(/registers mongoose models/);
  });
});
