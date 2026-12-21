/**
 * @vitest-environment node
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  parseSharedTagBands,
  previewStageNumber,
  sharedPrioritySlot,
  sharedRuleConditions,
  sharedRulePriorities,
} from '../previewSharedChatOrigin';

// infra/chatCompletion.ts only loads inside `sst`, so wiring is asserted against its source text.
const source = readFileSync(new URL('../chatCompletion.ts', import.meta.url), 'utf8');
const squashed = source.replace(/\s+/g, ' ');
const webSource = readFileSync(new URL('../web.ts', import.meta.url), 'utf8');
const contract = JSON.parse(readFileSync(new URL('../deploy-contract.json', import.meta.url), 'utf8')) as {
  deployEnv: string[];
};

describe('previewStageNumber', () => {
  it.each([
    ['pr8616', 8616],
    ['pr1', 1],
  ])('reads %s as %d', (stage, expected) => {
    expect(previewStageNumber(stage)).toBe(expected);
  });

  it.each(['production', 'dev', 'pr', 'pr12a', 'xpr12', 'jude', 'pr-demo-123'])('has no number for %s', stage => {
    expect(previewStageNumber(stage)).toBeUndefined();
  });
});

const BANDS = 'demo:0,other:1,last:9';
const prioritiesFor = (stage: string, bands: string | undefined = BANDS) => {
  const slot = sharedPrioritySlot(stage, bands);
  return slot === undefined ? undefined : sharedRulePriorities(slot);
};

describe('parseSharedTagBands', () => {
  it('reads tag and band pairs, ignoring blanks', () => {
    expect([...parseSharedTagBands(' demo:0 , other:3,, ')]).toEqual([
      ['demo', 0],
      ['other', 3],
    ]);
  });

  it.each([undefined, '', ' , '])('has no bands for %j', raw => {
    expect(parseSharedTagBands(raw).size).toBe(0);
  });

  it.each([
    ['demo', /<tag>:<band>/],
    ['demo:', /<tag>:<band>/],
    ['Demo:1', /<tag>:<band>/],
    ['demo:-1', /<tag>:<band>/],
    ['demo:1.5', /<tag>:<band>/],
    ['demo:10', /below 10/],
    ['demo:0,demo:1', /twice/],
    ['demo:2,other:2', /two tags/],
  ])('refuses %s', (raw, message) => {
    expect(() => parseSharedTagBands(raw)).toThrow(message);
  });
});

describe('sharedPrioritySlot', () => {
  it.each([
    ['pr1', 1],
    ['pr8616', 8616],
    ['pr14999', 14999],
    ['pr15000', 0],
    ['pr-demo-123', 15123],
    ['pr-demo-1123', 15123],
    ['pr-other-123', 16123],
    ['pr-last-999', 24999],
  ])('puts %s in slot %d', (stage, slot) => {
    expect(sharedPrioritySlot(stage, BANDS)).toBe(slot);
  });

  it.each([
    'production',
    'dev',
    'jude',
    'pr',
    'pr12a',
    'pr-demo-',
    'pr-demo-0',
    'pr-demo-012',
    'pr-Demo-1',
    'pr-demo-1-x',
  ])('has no slot for %s', stage => {
    expect(sharedPrioritySlot(stage, BANDS)).toBeUndefined();
  });

  it('has no slot for a tag without a band, so the stage keeps its own load balancer', () => {
    expect(sharedPrioritySlot('pr-unlisted-7', BANDS)).toBeUndefined();
    expect(sharedPrioritySlot('pr-demo-7', undefined)).toBeUndefined();
    expect(sharedPrioritySlot('pr-demo-7', '')).toBeUndefined();
  });

  it('reads the bands only for a tagged stage', () => {
    expect(sharedPrioritySlot('pr42', 'not a band list')).toBe(42);
    expect(sharedPrioritySlot('production', 'not a band list')).toBeUndefined();
    expect(() => sharedPrioritySlot('pr-demo-42', 'not a band list')).toThrow(/PREVIEW_CHAT_SHARED_TAG_BANDS/);
  });
});

describe('sharedRulePriorities', () => {
  it('gives each preview two adjacent priorities', () => {
    expect(prioritiesFor('pr8616')).toEqual({ cloudfront: 17233, direct: 17234 });
    expect(prioritiesFor('pr-demo-123')).toEqual({ cloudfront: 30247, direct: 30248 });
  });

  // A preview that is already live must keep its rules where they are when it redeploys.
  it('leaves every numeric stage below the numeric range on its earlier priorities', () => {
    for (let n = 1; n < 15000; n++) {
      expect(prioritiesFor(`pr${n}`)?.cloudfront).toBe(2 * (n % 24999) + 1);
    }
  });

  it('covers the listener priority range exactly', () => {
    expect(sharedRulePriorities(0)).toEqual({ cloudfront: 1, direct: 2 });
    expect(sharedRulePriorities(24999)).toEqual({ cloudfront: 49999, direct: 50000 });
    for (const slot of [-1, 25000, 1.5, Number.NaN]) {
      expect(() => sharedRulePriorities(slot)).toThrow(/outside/);
    }
  });

  it('never gives two stages inside one window the same priority', () => {
    const allBands = Array.from({ length: 10 }, (_, band) => `${String.fromCharCode(97 + band)}:${band}`).join(',');
    const stages = Array.from({ length: 15000 }, (_, i) => `pr${i + 1}`);
    for (let band = 0; band < 10; band++) {
      for (let n = 1; n <= 1000; n++) stages.push(`pr-${String.fromCharCode(97 + band)}-${n}`);
    }
    const used = new Set<number>();
    for (const stage of stages) {
      const priorities = prioritiesFor(stage, allBands);
      expect(priorities).toBeDefined();
      used.add(priorities!.cloudfront).add(priorities!.direct);
    }
    expect(used.size).toBe(2 * stages.length);
    expect(Math.min(...used)).toBe(1);
    expect(Math.max(...used)).toBe(50000);
  });

  it('keeps a tagged stage off the priorities of the numeric stage and of other tags with the same number', () => {
    for (const n of [1, 34, 999, 1000, 1565, 3212, 14999, 15000, 24999, 123456789]) {
      const numeric = prioritiesFor(`pr${n}`)!;
      const demo = prioritiesFor(`pr-demo-${n}`)!;
      const other = prioritiesFor(`pr-other-${n}`)!;
      const all = [numeric, demo, other].flatMap(p => [p.cloudfront, p.direct]);
      expect(new Set(all).size).toBe(6);
      expect(numeric.direct).toBeLessThanOrEqual(30000);
      expect(demo.cloudfront).toBeGreaterThan(30000);
      expect(demo.direct).toBeLessThanOrEqual(32000);
      expect(other.cloudfront).toBeGreaterThan(32000);
      expect(other.direct).toBeLessThanOrEqual(34000);
    }
  });
});

describe('sharedRuleConditions', () => {
  const host = 'chat-origin-pr1.preview.example.test';
  const directPaths = ['/process', '/health'] as const;

  it('matches the host and origin header for CloudFront, and the host, paths and NAT IPs for direct calls', () => {
    expect(
      sharedRuleConditions({
        host,
        originVerify: { header: 'x-b4m-origin-verify', value: 'secret' },
        directPaths,
        natCidrs: ['203.0.113.1/32'],
      })
    ).toEqual({
      cloudfront: [
        { hostHeader: { values: [host] } },
        { httpHeader: { httpHeaderName: 'x-b4m-origin-verify', values: ['secret'] } },
      ],
      direct: [
        { hostHeader: { values: [host] } },
        { pathPattern: { values: ['/process', '/health'] } },
        { sourceIp: { values: ['203.0.113.1/32'] } },
      ],
    });
  });

  it('forwards on the host alone with origin verification off', () => {
    expect(sharedRuleConditions({ host, directPaths, natCidrs: ['203.0.113.1/32'] })).toEqual({
      cloudfront: [{ hostHeader: { values: [host] } }],
    });
  });

  it('refuses more condition values than an ALB rule allows', () => {
    expect(() =>
      sharedRuleConditions({
        host,
        originVerify: { header: 'x-b4m-origin-verify', value: 'secret' },
        directPaths,
        natCidrs: ['203.0.113.1/32', '203.0.113.2/32', '203.0.113.3/32'],
      })
    ).toThrow(/condition values/);
  });
});

describe('ChatCompletion wiring for the shared preview load balancer', () => {
  it('reads the listener only on preview stages that use the shared certificate', () => {
    expect(squashed).toContain(
      'const sharedListenerArn = sharedOriginCertificateArn && originDomain && prioritySlot !== undefined ? process.env.PREVIEW_CHAT_SHARED_LISTENER_ARN || undefined : undefined;'
    );
    expect(squashed).toContain(
      'const prioritySlot = sharedPrioritySlot($app.stage, process.env.PREVIEW_CHAT_SHARED_TAG_BANDS);'
    );
    expect(source).toMatch(
      /const sharedOriginCertificateArn =\s*isPreviewStage && !\$dev \? process\.env\.PREVIEW_CHAT_ORIGIN_CERT_ARN/
    );
  });

  it('creates no load balancer of its own in shared mode', () => {
    expect(squashed).toContain('loadBalancer: sharedListenerTarget ? undefined : { public: true,');
  });

  it('attaches the service to the shared target group once the rules exist', () => {
    expect(squashed).toContain('targetGroupArn: sharedListenerTarget.attachedTargetGroupArn,');
    expect(squashed).toContain('$util.all([targetGroup.arn, ...rules.map(rule => rule.arn)]).apply(([arn]) => arn)');
  });

  it('keeps its rules out of the transform that only targets SST-named rules', () => {
    for (const name of source.match(/new aws\.lb\.ListenerRule\('(\w+)'/g) ?? []) {
      expect(name).not.toContain("'ChatCompletionListener");
    }
  });

  it('reuses the alias record name so a switch updates it in place', () => {
    expect(source.match(/createAlias\(\s*'ChatCompletionOrigin'/g)).toHaveLength(1);
  });

  it('admits the shared load balancer to the stage app security group on the container port', () => {
    expect(squashed).toContain("new aws.ec2.SecurityGroupRule( 'ChatCompletionAlbToTask'");
    expect(squashed).toContain('{ deleteBeforeReplace: true }');
    expect(squashed).toContain('securityGroupId: appSecurityGroup.id');
    expect(squashed).toContain('sharedListenerTarget.loadBalancer.securityGroups');
    expect(squashed).toContain('aws.lb.getListenerOutput({ arn: listenerArn }).loadBalancerArn');
  });

  it('keeps the default group rule on own-load-balancer stages so pre-move tasks stay reachable', () => {
    expect(squashed).toContain(
      "if (vpcId && !sharedListenerTarget) { new aws.ec2.SecurityGroupRule( 'ChatCompletionAlbToDefaultTask'"
    );
    expect(squashed).toContain('securityGroupId: transitionalDefaultSecurityGroupIds(vpcId).apply(ids => ids[0])');
  });

  it('hands the frontend the shared origin URL', () => {
    expect(webSource).toContain(
      '...(chatCompletionSharedOriginUrl ? { CHAT_COMPLETION_ORIGIN_URL: chatCompletionSharedOriginUrl } : {}),'
    );
  });

  it('tags the rules and the target group with the stage name, tagged or not', () => {
    expect(source).toContain('const tags = { [PREVIEW_SHARED_STAGE_TAG]: $app.stage };');
    expect(source.match(/^\s+tags,$/gm)).toHaveLength(3);
  });

  it('declares the deploy-time variables in the contract', () => {
    expect(contract.deployEnv).toContain('PREVIEW_CHAT_SHARED_LISTENER_ARN');
    expect(contract.deployEnv).toContain('PREVIEW_CHAT_SHARED_TAG_BANDS');
  });
});
