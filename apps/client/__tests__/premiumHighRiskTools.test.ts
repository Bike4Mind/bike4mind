import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Codegen for b4mContributions.highRiskTools, run in a sandbox tree as
// premiumApiKeyScopes.test.ts does.

const REAL_SCRIPT = join(__dirname, '../scripts/generate-premium-glue.mjs');
const GENERATED = 'packages/server-utils/src/premium-generated/premiumHighRiskTools.generated.ts';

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
  sandbox = mkdtempSync(join(tmpdir(), 'b4m-highrisktools-test-'));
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

describe('generateHighRiskTools', () => {
  it('emits an empty list when no package contributes', () => {
    expect(emitted(generate())).toEqual([]);
  });

  it('emits each contributed tool name once across packages', () => {
    writeOverlay('acme', { highRiskTools: ['acme_publish', 'acme_sync'] });
    writeOverlay('beta', { highRiskTools: ['acme_publish'] });
    const generated = generate();
    expect(generated).toContain('export const premiumHighRiskTools: readonly string[] = ');
    expect(emitted(generated)).toEqual(['acme_publish', 'acme_sync']);
  });

  it('emits an empty list for an empty array', () => {
    writeOverlay('acme', { highRiskTools: [] });
    expect(emitted(generate())).toEqual([]);
  });

  it.each([
    ['a non-array', { acme_publish: true }],
    ['a string', 'acme_publish'],
    ['an empty name', ['']],
    ['a name with a space', ['acme publish']],
    ['a non-string name', [1]],
  ])('rejects %s', (_, highRiskTools) => {
    writeOverlay('acme', { highRiskTools });
    expectRejected(/invalid highRiskTools from package "@bike4mind\/premium-acme"/);
  });
});
