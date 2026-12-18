/**
 * @vitest-environment node
 *
 * The boundary transform only reaches resources registered after it, and a deploy that does not run the
 * account's boundary policy must be able to leave it off. infra/ is an SST program and does not load
 * outside `sst`, so the ordering is a text match like callableFunctionRuntime.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { stripComments } from './helpers/infraSource';
import {
  WORKLOAD_BOUNDARY_ENV,
  WORKLOAD_BOUNDARY_POLICY_NAME,
  workloadBoundaryArn,
  workloadBoundaryEnabled,
} from '../workloadBoundary';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const config = stripComments(readFileSync(path.join(REPO_ROOT, 'sst.config.ts'), 'utf8'));

describe('workload boundary', () => {
  it('is off unless the deploy asks for it', () => {
    expect(workloadBoundaryEnabled({})).toBe(false);
    expect(workloadBoundaryEnabled({ [WORKLOAD_BOUNDARY_ENV]: 'false' })).toBe(false);
    expect(workloadBoundaryEnabled({ [WORKLOAD_BOUNDARY_ENV]: '1' })).toBe(false);
    expect(workloadBoundaryEnabled({ [WORKLOAD_BOUNDARY_ENV]: 'true' })).toBe(true);
  });

  it('names the policy the account provides, in the caller account', () => {
    expect(WORKLOAD_BOUNDARY_POLICY_NAME).toBe('bike4mind-sst-workload-boundary');
    expect(workloadBoundaryArn('aws', '111111111111').split(':')).toEqual([
      'arn',
      'aws',
      'iam',
      '',
      '111111111111',
      'policy/bike4mind-sst-workload-boundary',
    ]);
  });

  it('registers the role transform behind the switch, before any resource or ./infra import', () => {
    const run = config.slice(config.indexOf('async run()'));
    const transform = run.indexOf('$transform(aws.iam.Role');
    const gate = run.indexOf('if (workloadBoundaryEnabled())');
    expect(gate, 'the transform must sit inside the env switch').toBeGreaterThan(-1);
    expect(transform).toBeGreaterThan(gate);
    expect(run.slice(gate, transform)).not.toMatch(/\bnew\s+(sst|aws)\./);

    const firstResource = run.search(/\bnew\s+(sst|aws)\./);
    const infraImport = run.search(/import\(\s*['"]\.\/infra['"]\s*\)/);
    for (const later of [firstResource, infraImport].filter(index => index >= 0)) {
      expect(transform).toBeLessThan(later);
    }
  });

  it('keeps a boundary a role already sets', () => {
    expect(config).toMatch(/args\.permissionsBoundary\s*=\s*args\.permissionsBoundary\s*\?\?/);
  });

  it('is listed in the deploy contract, which the deployer reads to know what to supply', () => {
    const contract = JSON.parse(readFileSync(path.join(REPO_ROOT, 'infra/deploy-contract.json'), 'utf8'));
    expect(contract.deployEnv).toContain(WORKLOAD_BOUNDARY_ENV);
  });
});
