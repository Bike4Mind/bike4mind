import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Codegen for b4mContributions.systemPromptCategories, run in a sandbox tree as
// premiumApiKeyScopes.test.ts does.

const REAL_SCRIPT = join(__dirname, '../scripts/generate-premium-glue.mjs');
const GENERATED = 'packages/server-utils/src/premium-generated/premiumSystemPromptCategories.generated.ts';

let sandbox: string;
let script: string;
let clientRoot: string;

function writeOverlay(dir: string, contributions: Record<string, unknown>) {
  const overlayDir = join(sandbox, 'packages/premium', dir);
  mkdirSync(overlayDir, { recursive: true });
  writeFileSync(
    join(overlayDir, 'package.json'),
    JSON.stringify({ name: `@bike4mind/premium-${dir}`, b4mContributions: contributions })
  );
}

function runCodegen() {
  // CI is forced off: the script hard-fails a hydrated-but-unlinked tree when CI === 'true'.
  return spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, CI: '' } });
}

function generate() {
  const result = runCodegen();
  expect(result.status, result.stderr).toBe(0);
  return readFileSync(join(sandbox, GENERATED), 'utf8');
}

function expectRejected(pattern: RegExp) {
  const result = runCodegen();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toMatch(pattern);
}

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'b4m-promptcategories-test-'));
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
});

const emitted = (generated: string): unknown =>
  JSON.parse(generated.slice(generated.indexOf('= ') + 2, generated.lastIndexOf(';')));

describe('generateSystemPromptCategories', () => {
  it('emits an empty list when no package contributes', () => {
    expect(emitted(generate())).toEqual([]);
  });

  it('emits each contributed category as a value and label row', () => {
    writeOverlay('acme', { systemPromptCategories: { acme_ops: 'Acme Ops', acme_sales: 'Acme Sales' } });
    const generated = generate();
    expect(generated).toContain("import type { SystemPromptCategoryContribution } from '@bike4mind/common';");
    expect(emitted(generated)).toEqual([
      { value: 'acme_ops', label: 'Acme Ops' },
      { value: 'acme_sales', label: 'Acme Sales' },
    ]);
  });

  it('accepts a label holding the zero-width joiners some scripts need', () => {
    writeOverlay('acme', { systemPromptCategories: { acme_ops: 'Acme\u200cOps\u200dx' } });
    expect(emitted(generate())).toEqual([{ value: 'acme_ops', label: 'Acme\u200cOps\u200dx' }]);
  });

  it('merges the same label declared by two packages', () => {
    writeOverlay('acme', { systemPromptCategories: { acme_ops: 'Acme Ops' } });
    writeOverlay('beta', { systemPromptCategories: { acme_ops: 'Acme Ops' } });
    expect(emitted(generate())).toEqual([{ value: 'acme_ops', label: 'Acme Ops' }]);
  });

  it('rejects two packages labelling one value differently', () => {
    writeOverlay('acme', { systemPromptCategories: { acme_ops: 'Acme Ops' } });
    writeOverlay('beta', { systemPromptCategories: { acme_ops: 'Other' } });
    expectRejected(/names "acme_ops" differently/);
  });

  it.each([
    ['a non-object', ['acme_ops']],
    ['an uppercase value', { Acme: 'Acme' }],
    ['an empty value', { '': 'Acme' }],
    ['a reserved value', { constructor: 'Acme' }],
    ['a label with a newline', { acme_ops: 'Acme\nOps' }],
    ['a label with a bidi override', { acme_ops: 'Acme \u202eOps' }],
    ['a label with a zero-width space', { acme_ops: 'Acme\u200bOps' }],
    ['an empty label', { acme_ops: '' }],
    ['a label over 60 characters', { acme_ops: 'a'.repeat(61) }],
    ['a non-string label', { acme_ops: 1 }],
  ])('rejects %s', (_, systemPromptCategories) => {
    writeOverlay('acme', { systemPromptCategories });
    expectRejected(/invalid systemPromptCategories from package "@bike4mind\/premium-acme"/);
  });
});
