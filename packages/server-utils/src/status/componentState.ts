import {
  stateToVendorIndicator,
  worstState,
  type DisplayState,
  type StatusComponentRuntime,
} from '@bike4mind/common/status';
import type { ProbeStateRecord } from './hysteresis';
import type { StatusProbe } from './registry';
import { PROBE_STALE_INTERVALS } from './schedule';

export const VENDOR_PROBE_PREFIX = 'vendor.';

export function isVendorProbe(probe: Pick<StatusProbe, 'key'>): boolean {
  return probe.key.startsWith(VENDOR_PROBE_PREFIX);
}

/** A probe with no result for three intervals reads unknown; the tick and the projection both call this. */
export function probeEffectiveState(
  state: Pick<ProbeStateRecord, 'state' | 'lastResultAt'> | null | undefined,
  intervalSec: number,
  now: Date
): DisplayState {
  if (!state) return 'unknown';
  const age = now.getTime() - state.lastResultAt.getTime();
  return age > PROBE_STALE_INTERVALS * intervalSec * 1000 ? 'unknown' : state.state;
}

/** A probe feeds the component it names, and, on a core component, any probe the component lists. */
export function probeFeedsComponent(
  probe: Pick<StatusProbe, 'key' | 'componentKey'>,
  component: { key: string; source?: string; probeKeys?: readonly string[] }
): boolean {
  return (
    probe.componentKey === component.key || (component.source === 'core' && !!component.probeKeys?.includes(probe.key))
  );
}

export type ComponentAutomatic = Pick<StatusComponentRuntime, 'automaticState' | 'vendorFeed'>;

export interface ComponentStateInput {
  componentKey: string;
  source?: string;
  /** Probes of other components that also feed this one, e.g. the mail probe on a sign-in sub-row. */
  probeKeys?: readonly string[];
  monitoring: 'probed' | 'manual' | 'vendor';
  probes: readonly Pick<StatusProbe, 'key' | 'componentKey' | 'tier' | 'intervalSec'>[];
  states: ReadonlyMap<string, Pick<ProbeStateRecord, 'state' | 'lastResultAt'>>;
  now: Date;
}

/**
 * Automatic state of a component, or null when it has no public-tier probe and is manual. Only
 * public-tier probes count; known states win over unknown ones. Vendor rows read the feed probe
 * alone, so our own signals never change them.
 */
export function computeComponentAutomatic(input: ComponentStateInput): ComponentAutomatic | null {
  const own = input.probes.filter(probe =>
    probeFeedsComponent(probe, { key: input.componentKey, source: input.source, probeKeys: input.probeKeys })
  );

  if (input.monitoring === 'vendor') {
    const feedProbe = own.find(probe => isVendorProbe(probe) && probe.tier === 'public');
    if (!feedProbe) return null;
    const stored = input.states.get(feedProbe.key);
    // stepProbeState stamps epoch 0 until the first fetch that carried an indicator.
    if (!stored || stored.lastResultAt.getTime() === 0) return { automaticState: 'unknown', vendorFeed: null };
    const effective = probeEffectiveState(stored, feedProbe.intervalSec, input.now);
    return {
      automaticState: effective,
      vendorFeed: { indicator: stateToVendorIndicator(effective), checkedAt: stored.lastResultAt },
    };
  }

  const publicProbes = own.filter(probe => probe.tier === 'public' && !isVendorProbe(probe));
  if (publicProbes.length === 0) return null;
  const states = publicProbes.map(probe =>
    probeEffectiveState(input.states.get(probe.key), probe.intervalSec, input.now)
  );
  return { automaticState: worstState(states) };
}
