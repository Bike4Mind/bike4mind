/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest';

import { assertNoNewVerbs, compactIamPolicy, compactIamPolicyJson } from '../compactIamPolicy';

type Statement = { Effect: string; Action: string | string[]; Resource: string | string[]; [key: string]: unknown };
type Policy = { Version: string; Statement: Statement[] };

const arr = (value: string | string[]) => (Array.isArray(value) ? value : [value]);
const pairs = (policy: Policy) =>
  new Set(policy.Statement.flatMap(s => arr(s.Action).flatMap(a => arr(s.Resource).map(r => `${a} ${r}`))));
const compactBytes = (policy: unknown) => JSON.stringify(policy).length;
const arn = (service: string, name: string) => `res/${service}/regionx/accountx/${name}`;

/**
 * A policy shaped like the one SST builds for a server role on a long preview stage: many statements
 * with `*` resources, runs of statements sharing one action set over different long stage-prefixed
 * resources, and single statements that cannot merge. All names are synthetic.
 */
function syntheticStagePolicy(stage: string): Policy {
  const statements: Statement[] = [];
  for (let i = 0; i < 20; i++) {
    statements.push({ Effect: 'Allow', Action: [`wild${i}:Alpha`, `wild${i}:Beta`], Resource: '*' });
  }
  const runs = [
    { verb: ['svcrun:Alpha'], count: 12 },
    { verb: ['svcrun:Beta', 'svcrun:Gamma'], count: 8 },
    { verb: ['svcrun:Delta'], count: 7 },
  ];
  for (const { verb, count } of runs) {
    for (let i = 0; i < count; i++) {
      statements.push({
        Effect: 'Allow',
        Action: verb,
        Resource: [
          arn('svcrun', `thing-${stage}-resource${i}-0123456789abcdef0123456789abcdef`),
          arn('svcrun', `thing-${stage}-resource${i}-0123456789abcdef0123456789abcdef/*`),
        ],
      });
    }
  }
  for (let i = 0; i < 15; i++) {
    statements.push({
      Effect: 'Allow',
      Action: `single${i}:Alpha`,
      Resource: arn(`single${i}`, `thing-${stage}-unique-${i}-0123456789abcdef0123456789abcdef`),
    });
  }
  return { Version: '2012-10-17', Statement: statements };
}

describe('compactIamPolicy', () => {
  it('merges wildcard-resource statements into one with the union of actions', () => {
    const out = compactIamPolicy({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: 'svc:Send', Resource: arn('svc', 'thing-1') },
        { Effect: 'Allow', Action: ['svc:Beta', 'svc:Alpha'], Resource: '*' },
        { Effect: 'Allow', Action: 'svc:Alpha', Resource: ['*'] },
        { Effect: 'Allow', Action: 'svc:Gamma', Resource: '*' },
      ],
    }) as Policy;
    expect(out.Statement).toEqual([
      { Effect: 'Allow', Action: 'svc:Send', Resource: arn('svc', 'thing-1') },
      { Effect: 'Allow', Action: ['svc:Alpha', 'svc:Beta', 'svc:Gamma'], Resource: '*' },
    ]);
  });

  it('merges statements with an identical action set into the union of resources', () => {
    const out = compactIamPolicy({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: ['svc:Put', 'svc:Get'], Resource: arn('svc', 'thing-b') },
        { Effect: 'Allow', Action: ['svc:Get', 'svc:Put'], Resource: [arn('svc', 'thing-a'), arn('svc', 'thing-b')] },
      ],
    }) as Policy;
    expect(out.Statement).toEqual([
      { Effect: 'Allow', Action: ['svc:Get', 'svc:Put'], Resource: [arn('svc', 'thing-a'), arn('svc', 'thing-b')] },
    ]);
  });

  it('leaves Deny, Condition, NotAction, NotResource, Principal and Sid statements untouched and in place', () => {
    const untouched: Statement[] = [
      { Effect: 'Deny', Action: 'svc:Alpha', Resource: '*' },
      { Effect: 'Allow', Action: 'svc:Alpha', Resource: '*', Condition: { Bool: { k: 'true' } } },
      { Effect: 'Allow', NotAction: 'svc:Alpha', Resource: '*' } as unknown as Statement,
      { Effect: 'Allow', Action: 'svc:Alpha', NotResource: 'res/a' } as unknown as Statement,
      { Effect: 'Allow', Action: 'svc:Alpha', Resource: '*', Sid: 'Keep' },
      { Effect: 'Allow', Action: 'svc:Alpha', Resource: 'res/a', Principal: '*' },
    ];
    const merged = [
      { Effect: 'Allow', Action: 'other:Alpha', Resource: '*' },
      { Effect: 'Allow', Action: 'other:Beta', Resource: '*' },
    ];
    const out = compactIamPolicy({
      Version: '2012-10-17',
      Statement: [untouched[0], merged[0], ...untouched.slice(1), merged[1]],
    }) as Policy;
    expect(out.Statement).toEqual([
      untouched[0],
      { Effect: 'Allow', Action: ['other:Alpha', 'other:Beta'], Resource: '*' },
      ...untouched.slice(1),
    ]);
  });

  it('keeps Version and is idempotent and deterministic', () => {
    const policy = syntheticStagePolicy('pr-synthetic-stage-0001');
    const once = compactIamPolicy(policy) as Policy;
    expect(once.Version).toBe('2012-10-17');
    expect(compactIamPolicy(once)).toEqual(once);
    expect(compactIamPolicyJson(JSON.stringify(policy))).toBe(compactIamPolicyJson(JSON.stringify(once)));
  });

  it('never emits an action its input did not carry', () => {
    const policy = syntheticStagePolicy('pr-synthetic-stage-0001');
    const inputActions = new Set(policy.Statement.flatMap(s => arr(s.Action)));
    const out = compactIamPolicy(policy) as Policy;
    for (const verb of out.Statement.flatMap(s => arr(s.Action))) expect(inputActions.has(verb)).toBe(true);
  });

  it('throws when the output carries an action absent from the input', () => {
    const input = [{ Effect: 'Allow', Action: 'svc:Alpha', Resource: '*' }];
    expect(() => assertNoNewVerbs(input, input)).not.toThrow();
    expect(() =>
      assertNoNewVerbs(input, [{ Effect: 'Allow', Action: ['svc:Alpha', 'svc:Beta'], Resource: '*' }])
    ).toThrow(/svc:Beta/);
  });

  describe('a server role policy on a long stage name', () => {
    const policy = syntheticStagePolicy('pr-synthetic-stage-0001');
    const out = compactIamPolicy(policy) as Policy;

    it('starts over the 10,240 byte inline policy cap', () => {
      expect(compactBytes(policy)).toBeGreaterThan(10_240);
      expect(compactBytes(policy)).toBeLessThan(11_500);
    });

    it('lands well under the cap with fewer statements', () => {
      expect(compactBytes(out)).toBeLessThan(9_000);
      expect(out.Statement.length).toBeLessThan(policy.Statement.length);
    });

    it('allows exactly the same (action, resource) pairs', () => {
      expect(pairs(out)).toEqual(pairs(policy));
    });
  });
});
