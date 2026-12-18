// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { breakGlassOperatorStatements } from '../statusBreakGlassOperators';

vi.mock('@bike4mind/infra', async () => ({
  ...(await import('../../b4m-core/infra/src/stageGating')),
  ...(await import('../../b4m-core/infra/src/statusPageMetricSpecs')),
}));

const ARN = ['arn', 'aws'].join(':');

const SITE_ENV = {
  STATUS_PAGE_URL: 'https://status.example.com',
  STATUS_SNAPSHOT_BUCKET: 'snapshots',
  STATUS_PRIVATE_BUCKET: 'private',
  STATUS_SNAPSHOT_REGION: 'us-east-2',
  STATUS_EXTERNAL_WATCH_REGION: 'us-west-2',
};

// Resources are typed as Outputs; the stubbed $interpolate below makes them plain strings at runtime.
type Statement = ReturnType<typeof breakGlassOperatorStatements>[number];

async function load(stage: string, env: Record<string, string | undefined>) {
  const created: { type: string; name: string; args: Record<string, unknown> }[] = [];
  const resource = (type: string) =>
    vi.fn(function (this: Record<string, unknown>, name: string, args: Record<string, unknown>) {
      created.push({ type, name, args });
      this.name = args.name ?? name;
    });
  vi.resetModules();
  vi.stubGlobal('$app', { name: 'test-app', stage });
  vi.stubGlobal('aws', {
    getPartitionOutput: () => ({ partition: 'aws' }),
    iam: {
      Group: resource('Group'),
      GroupPolicy: resource('GroupPolicy'),
      getPolicyDocumentOutput: (args: { statements: Statement[] }) => ({ json: args.statements }),
    },
  });
  vi.stubGlobal('$interpolate', (strings: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: strings }, ...values)
  );
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const mod = await import('../statusBreakGlassOperators');
  return { created, statements: mod.breakGlassOperatorStatements() };
}

beforeEach(() => {
  for (const key of Object.keys(SITE_ENV)) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('status break-glass operators', () => {
  it('creates nothing when the status site env is unset', async () => {
    const { created, statements } = await load('production', {});
    expect(created).toEqual([]);
    expect(statements).toEqual([]);
  });

  it('creates only a group and its policy: no users, access keys or memberships', async () => {
    const { created, statements } = await load('production', SITE_ENV);
    expect(created.map(r => r.type)).toEqual(['Group', 'GroupPolicy']);
    expect(created[1].args).toEqual({ group: 'test-app-production-status-breakglass-operators', policy: statements });
    const source = readFileSync(join(__dirname, '../statusBreakGlassOperators.ts'), 'utf8');
    expect(source).not.toMatch(/iam\.(User|AccessKey|GroupMembership|UserGroupMembership)\b/);
  });

  it('conditions every allow on MFA and denies the same resources without it', async () => {
    const { statements } = await load('production', SITE_ENV);
    const allows = statements.filter(s => s.effect !== 'Deny');
    const denies = statements.filter(s => s.effect === 'Deny');
    expect(allows.length).toBeGreaterThan(0);
    for (const allow of allows) {
      expect(allow.conditions).toContainEqual({
        test: 'Bool',
        variable: 'aws:MultiFactorAuthPresent',
        values: ['true'],
      });
    }
    expect(denies).toHaveLength(1);
    expect(denies[0].conditions).toEqual([
      { test: 'BoolIfExists', variable: 'aws:MultiFactorAuthPresent', values: ['false'] },
    ]);
    expect(new Set(denies[0].resources)).toEqual(new Set(allows.flatMap(s => s.resources)));
  });

  it('scopes journal writes and listing to the caller user name, emitted as the literal IAM variable', async () => {
    const { statements } = await load('production', SITE_ENV);
    const username = '$' + '{aws:username}';
    expect(statements).toContainEqual(
      expect.objectContaining({
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: [`${ARN}:s3:::private/breakglass/journal/${username}/*`],
      })
    );
    const list = statements.find(s => s.actions.includes('s3:ListBucket') && s.effect !== 'Deny');
    expect(list?.resources).toEqual([`${ARN}:s3:::private`]);
    expect(list?.conditions).toContainEqual({
      test: 'StringLike',
      variable: 's3:prefix',
      values: [`breakglass/journal/${username}/*`],
    });
    const writable = statements.filter(s => s.effect !== 'Deny' && s.actions.includes('s3:PutObject'));
    expect(writable.flatMap(s => s.resources).sort()).toEqual([
      `${ARN}:s3:::private/breakglass/journal/${username}/*`,
      `${ARN}:s3:::snapshots/data/v1/breakglass.json`,
    ]);
  });
});
