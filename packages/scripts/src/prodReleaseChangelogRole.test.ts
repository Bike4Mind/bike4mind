import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Guard: prod-release.yml runs with the narrow changelog role, without `sst shell`, and goes red
 * after the release when the AI changelog fell back. Text-matched like the sibling workflow guards.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const yaml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'prod-release.yml'), 'utf8');

function stepBlock(name: string): string {
  const start = yaml.indexOf(`- name: ${name}\n`);
  if (start === -1) throw new Error(`step not found in prod-release.yml: ${name}`);
  const next = yaml.indexOf('\n      - name: ', start + 1);
  return yaml.slice(start, next === -1 ? undefined : next);
}

const FAIL_STEP = 'Fail when the AI changelog fell back';

describe('prod-release.yml changelog role and fallback gate', () => {
  it('does not run through sst shell or pin a stage', () => {
    expect(yaml).not.toMatch(/sst shell/);
    expect(yaml).not.toMatch(/SST_STAGE|SEED_STAGE_NAME|AWS_DEV_ROLE_ARN/);
  });

  it('assumes the changelog role from AWS_RELEASE_CHANGELOG_ROLE_ARN', () => {
    expect(stepBlock('Configure AWS credentials')).toContain(
      'role-to-assume: ${{ secrets.AWS_RELEASE_CHANGELOG_ROLE_ARN }}'
    );
  });

  it('keeps the prod-release environment the role trusts', () => {
    expect(yaml).toMatch(/^\s+environment: prod-release$/m);
  });

  it('runs the release script directly with pnpm', () => {
    expect(stepBlock('Create production release')).toContain(
      'pnpm --filter @bike4mind/scripts create-prod-release --target-sha "$DEPLOYED_SHA"'
    );
  });

  it('has a final step that fails the run when the changelog fell back', () => {
    const block = stepBlock(FAIL_STEP);
    expect(block.split('\n').map(l => l.trim())).toContain(
      "if: always() && steps.create.outputs.ai_changelog == 'fallback'"
    );
    expect(block).toMatch(/^\s+exit 1$/m);
    // Through env, never inlined into the script: the reason can carry provider error text.
    expect(block).toContain('FALLBACK_REASON: ${{ steps.create.outputs.ai_changelog_reason }}');
    expect(block).toMatch(/echo "::error::.*\$FALLBACK_REASON/);
    expect(yaml.indexOf(`- name: ${FAIL_STEP}\n`)).toBeGreaterThan(yaml.indexOf('- name: Request release video\n'));
    expect(yaml.indexOf(`- name: ${FAIL_STEP}\n`)).toBeGreaterThan(yaml.indexOf('- name: Summary\n'));
  });
});
