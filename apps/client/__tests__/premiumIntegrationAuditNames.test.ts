import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Codegen for b4mContributions.integrationAuditNames, run in a sandbox tree as
// premiumApiKeyScopes.test.ts does.

const REAL_SCRIPT = join(__dirname, '../scripts/generate-premium-glue.mjs');
const GENERATED = 'packages/server-utils/src/premium-generated/premiumIntegrationAuditNames.generated.ts';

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
  sandbox = mkdtempSync(join(tmpdir(), 'b4m-integrationauditnames-test-'));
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

describe('generateIntegrationAuditNames', () => {
  it('emits an empty list when no package contributes', () => {
    expect(emitted(generate())).toEqual([]);
  });

  it('emits each contributed integration audit name once across packages', () => {
    writeOverlay('acme', { integrationAuditNames: ['acme_webhook', 'acme_oauth'] });
    writeOverlay('beta', { integrationAuditNames: ['acme_webhook'] });
    const generated = generate();
    expect(generated).toContain('export const premiumIntegrationAuditNames: readonly string[] = ');
    expect(emitted(generated)).toEqual(['acme_webhook', 'acme_oauth']);
  });

  it('emits an empty list for an empty array', () => {
    writeOverlay('acme', { integrationAuditNames: [] });
    expect(emitted(generate())).toEqual([]);
  });

  it.each([
    ['a non-array', { acme_webhook: true }],
    ['a string', 'acme_webhook'],
    ['an empty name', ['']],
    ['a name with a space', ['acme webhook']],
    ['a non-string name', [1]],
    ['an uppercase name', ['Acme']],
    ['a hyphenated name', ['acme-webhook']],
    ['a 65-character name', ['a'.repeat(65)]],
  ])('rejects %s', (_, integrationAuditNames) => {
    writeOverlay('acme', { integrationAuditNames });
    expectRejected(/invalid integrationAuditNames from package "@bike4mind\/premium-acme"/);
  });
});
