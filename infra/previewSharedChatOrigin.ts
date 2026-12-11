// Pure helpers for the preview ChatCompletion load balancer that previews share
// (infra/chatCompletion.ts, infra/preview-shared-chat-origin-alb.md). No SST globals, so they are unit-tested
// directly.

import { createHash } from 'node:crypto';
import { PREVIEW_STAGE_PATTERN } from '@bike4mind/infra';

export const PREVIEW_SHARED_STAGE_TAG = 'b4m:preview-stage';

const PRIORITY_SLOTS = 24999;

// The slot a preview stage takes its listener rule priorities from: the PR number for `pr<N>`, a hash of the full
// stage name for tagged `pr-<tag>-<N>` stages (so `pr-a-50` and `pr-b-50` differ), undefined for any other stage.
// ponytail: a hashed slot can collide with a live preview's slot (tagged or plain). The ALB then rejects the used
// priority and the later of the two deploys fails loudly; traffic is never mixed. Odds are tiny (about 25 live
// previews in 24999 slots). Until one deploy is removed the clash stays, since the slot is stable. Upgrade to a
// reserved range or a free-priority lookup if it ever happens.
export function previewRuleSlot(stage: string): number | undefined {
  if (!PREVIEW_STAGE_PATTERN.test(stage)) return undefined;
  const plain = /^pr(\d+)$/.exec(stage);
  if (plain) return Number(plain[1]);
  return createHash('sha256').update(stage).digest().readUInt32BE(0) % PRIORITY_SLOTS;
}

// Each preview owns two adjacent priorities on the shared listener, derived from its rule slot so concurrent
// deploys never race for one. Hosts are unique per preview, so ordering between previews does not matter; only
// uniqueness does. Range 1..49999 (ALB allows 1..50000).
export function sharedRulePriorities(slot: number): { cloudfront: number; direct: number } {
  const base = 2 * (slot % PRIORITY_SLOTS) + 1;
  return { cloudfront: base, direct: base + 1 };
}

type HostCondition = { hostHeader: { values: string[] } };
type HeaderCondition = { httpHeader: { httpHeaderName: string; values: string[] } };
type PathCondition = { pathPattern: { values: string[] } };
type SourceIpCondition = { sourceIp: { values: string[] } };

const MAX_CONDITION_VALUES = 5;

// Same admission as a stage's own load balancer: CloudFront requests carrying the stage's origin header, plus the
// direct paths from the NAT egress IPs. With origin verification off, the host alone forwards.
export function sharedRuleConditions(args: {
  host: string;
  originVerify?: { header: string; value: string };
  directPaths: readonly string[];
  natCidrs: string[];
}): {
  cloudfront: Array<HostCondition | HeaderCondition>;
  direct?: Array<HostCondition | PathCondition | SourceIpCondition>;
} {
  const host: HostCondition = { hostHeader: { values: [args.host] } };
  if (!args.originVerify) return { cloudfront: [host] };
  const directValues = 1 + args.directPaths.length + args.natCidrs.length;
  if (directValues > MAX_CONDITION_VALUES) {
    throw new Error(
      `The shared preview direct-path rule needs ${directValues} condition values; an ALB rule allows ${MAX_CONDITION_VALUES}.`
    );
  }
  return {
    cloudfront: [host, { httpHeader: { httpHeaderName: args.originVerify.header, values: [args.originVerify.value] } }],
    direct: [host, { pathPattern: { values: [...args.directPaths] } }, { sourceIp: { values: args.natCidrs } }],
  };
}
