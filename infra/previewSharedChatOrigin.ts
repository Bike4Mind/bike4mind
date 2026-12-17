// Pure helpers for the preview ChatCompletion load balancer that previews share
// (infra/chatCompletion.ts, infra/preview-shared-chat-origin-alb.md). No SST globals, so they are unit-tested
// directly.

export const PREVIEW_SHARED_STAGE_TAG = 'b4m:preview-stage';

// Priorities run 1..50000 and a preview owns two adjacent ones, so the listener has 25000 slots. `pr<digits>`
// stages keep the first NUMERIC_SLOTS; each tag of a `pr-<tag>-<digits>` stage owns one band of TAG_BAND_SLOTS
// after them. The ranges never overlap, so a tagged stage cannot land on a numeric stage's or another tag's.
const NUMERIC_SLOTS = 15000;
const TAG_BANDS = 10;
const TAG_BAND_SLOTS = 1000;
const TOTAL_SLOTS = NUMERIC_SLOTS + TAG_BANDS * TAG_BAND_SLOTS;

const SHARED_TAG_BANDS_VARIABLE = 'PREVIEW_CHAT_SHARED_TAG_BANDS';

export function previewStageNumber(stage: string): number | undefined {
  const match = /^pr(\d+)$/.exec(stage);
  return match ? Number(match[1]) : undefined;
}

// No leading zeros, so one tagged stage name is one (tag, number) pair.
function taggedPreviewStage(stage: string): { tag: string; number: number } | undefined {
  const match = /^pr-([a-z]+)-([1-9]\d*)$/.exec(stage);
  return match ? { tag: match[1], number: Number(match[2]) } : undefined;
}

// Comma separated `<tag>:<band>` pairs, for example `demo:0,other:1`. The band is written out, not taken from
// the position, so removing or reordering an entry never moves another tag's live rules.
export function parseSharedTagBands(raw: string | undefined): Map<string, number> {
  const bands = new Map<string, number>();
  const taken = new Set<number>();
  for (const entry of (raw ?? '').split(',')) {
    const pair = entry.trim();
    if (!pair) continue;
    const match = /^([a-z]+):(\d+)$/.exec(pair);
    if (!match) throw new Error(`${SHARED_TAG_BANDS_VARIABLE} entry "${pair}" must look like <tag>:<band>.`);
    const [, tag, digits] = match;
    const band = Number(digits);
    if (band >= TAG_BANDS) {
      throw new Error(`${SHARED_TAG_BANDS_VARIABLE} band ${digits} for "${tag}" must be below ${TAG_BANDS}.`);
    }
    if (bands.has(tag)) throw new Error(`${SHARED_TAG_BANDS_VARIABLE} lists the tag "${tag}" twice.`);
    if (taken.has(band)) throw new Error(`${SHARED_TAG_BANDS_VARIABLE} gives band ${band} to two tags.`);
    bands.set(tag, band);
    taken.add(band);
  }
  return bands;
}

// Undefined when the stage does not share the listener: not a preview, or a tagged stage whose tag has no band.
// The bands are parsed only for a tagged stage, so a malformed value cannot fail a `pr<digits>` deploy.
export function sharedPrioritySlot(stage: string, tagBands: string | undefined): number | undefined {
  const number = previewStageNumber(stage);
  if (number !== undefined) return number % NUMERIC_SLOTS;
  const tagged = taggedPreviewStage(stage);
  if (!tagged) return undefined;
  const band = parseSharedTagBands(tagBands).get(tagged.tag);
  return band === undefined ? undefined : NUMERIC_SLOTS + band * TAG_BAND_SLOTS + (tagged.number % TAG_BAND_SLOTS);
}

// Each slot is two adjacent priorities, derived from the stage name so concurrent deploys never race for one.
// Hosts are unique per preview, so ordering between previews does not matter; only uniqueness does.
export function sharedRulePriorities(slot: number): { cloudfront: number; direct: number } {
  if (!Number.isInteger(slot) || slot < 0 || slot >= TOTAL_SLOTS) {
    throw new Error(`Shared listener slot ${slot} is outside 0..${TOTAL_SLOTS - 1}.`);
  }
  const base = 2 * slot + 1;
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
