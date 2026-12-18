import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REAL_SCRIPT = join(__dirname, '../scripts/generate-premium-glue.mjs');
const PKG_NAME = '@bike4mind/premium-named';

let sandbox: string;
let clientRoot: string;

function writeOverlay(contributions: Record<string, unknown>, dir = 'named', name = PKG_NAME) {
  const overlayDir = join(sandbox, 'packages/premium', dir);
  mkdirSync(join(overlayDir, 'src'), { recursive: true });
  writeFileSync(
    join(overlayDir, 'package.json'),
    JSON.stringify({ name, b4mContributions: { infra: true, ...contributions } })
  );
  writeFileSync(join(overlayDir, 'src/infra.ts'), 'export function contributeInfra() {}\n');
}

function writeSst(glueName: string) {
  writeFileSync(
    join(sandbox, 'sst.config.ts'),
    `await import('./infra/premium-generated/${glueName}-infra.generated');\n`
  );
}

function runCodegen() {
  return spawnSync(process.execPath, [join(clientRoot, 'scripts/generate-premium-glue.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, CI: '' },
  });
}

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'b4m-glue-name-test-'));
  clientRoot = join(sandbox, 'apps/client');
  mkdirSync(join(clientRoot, 'scripts'), { recursive: true });
  cpSync(REAL_SCRIPT, join(clientRoot, 'scripts/generate-premium-glue.mjs'));
  mkdirSync(join(clientRoot, 'pages/api'), { recursive: true });
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

describe('infra glue naming', () => {
  it('names the glue from infraGlueName and imports the overlay directory source', () => {
    writeOverlay({ infraGlueName: 'neutral-a' });
    writeSst('neutral-a');
    const result = runCodegen();
    expect(result.status, result.stderr).toBe(0);

    const glue = readFileSync(join(sandbox, 'infra/premium-generated/neutral-a-infra.generated.ts'), 'utf8');
    expect(glue).toContain(`from '../../packages/premium/named/src/infra'`);
    expect(existsSync(join(sandbox, 'infra/premium-generated/named-infra.generated.ts'))).toBe(false);
  });

  it('falls back to the directory name without infraGlueName', () => {
    writeOverlay({});
    writeSst('named');
    const result = runCodegen();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(sandbox, 'infra/premium-generated/named-infra.generated.ts'), 'utf8')).toContain(
      `from '../../packages/premium/named/src/infra'`
    );
  });

  it('rejects a malformed infraGlueName', () => {
    writeOverlay({ infraGlueName: '../evil' });
    writeSst('named');
    const result = runCodegen();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('invalid infraGlueName');
  });

  it('fails when an overlay declares infra that sst.config.ts does not import', () => {
    writeOverlay({ infraGlueName: 'neutral-a' });
    writeSst('named');
    const result = runCodegen();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('no matching import');
    expect(result.stderr).toContain('set b4mContributions.infraGlueName');
    expect(result.stderr).toContain('(unclaimed: named)');
  });

  it('writes no glue when the import check fails', () => {
    writeOverlay({ infraGlueName: 'neutral-a' });
    writeSst('named');
    const result = runCodegen();
    expect(result.status).not.toBe(0);
    expect(existsSync(join(sandbox, 'infra/premium-generated/named-infra.generated.ts'))).toBe(false);
    expect(existsSync(join(clientRoot, 'app/premium-generated'))).toBe(false);
  });

  it('skips the import check in a tree without sst.config.ts', () => {
    writeOverlay({ infraGlueName: 'neutral-a' });
    const result = runCodegen();
    expect(result.status).toBe(0);
  });

  it('fails when two overlays claim the same glue name', () => {
    writeOverlay({ infraGlueName: 'neutral-a' });
    writeOverlay({ infraGlueName: 'neutral-a' }, 'other', '@bike4mind/premium-other');
    writeSst('neutral-a');
    const result = runCodegen();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('is claimed by both');
  });
});
