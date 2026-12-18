import type { DisplayState } from '@bike4mind/common/status';

export const STATE_LABEL: Record<DisplayState, string> = {
  operational: 'Operational',
  degraded: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
  unknown: 'Unknown',
};

const ICON_PATH: Record<DisplayState, string> = {
  operational: 'M3 8.5l3.2 3.2L13 4.8',
  degraded: 'M3 8h10',
  partial_outage: 'M8 3.5v5.5M8 12v.5',
  major_outage: 'M4 4l8 8M12 4l-8 8',
  unknown: 'M6 6.2a2 2 0 113 1.7c-.7.5-1 .9-1 1.6M8 12v.5',
};

export function StateIcon({ state }: { state: DisplayState }) {
  return (
    <svg className="su-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        d={ICON_PATH[state]}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** State is always icon plus text, never colour alone. */
export function StatePill({ state, label }: { state: DisplayState; label?: string }) {
  return (
    <span className="su-pill" data-state={state}>
      <StateIcon state={state} />
      <span>{label ?? STATE_LABEL[state]}</span>
    </span>
  );
}
