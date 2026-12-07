import { useEffect, useId, useState, type KeyboardEvent } from 'react';
import { formatBasisPoints, formatUptimePercent, type BarCode, type PublicUptime } from '@bike4mind/common/status';
import { addUtcDays, formatUtcDay, pluralize } from '../format';

type DayTuple = PublicUptime['components'][number]['days'][number];

const BAR_LABEL: Record<BarCode, string> = {
  o: 'Operational',
  d: 'Degraded performance',
  p: 'Partial outage',
  m: 'Major outage',
  x: 'Maintenance',
  n: 'No data',
};

const NARROW_QUERY = '(max-width: 639px)';
const NARROW_DAYS = 30;

function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(NARROW_QUERY);
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return narrow;
}

export interface UptimeBarsProps {
  name: string;
  /** The last day the tuples cover, as a UTC day. */
  to: string;
  days: readonly DayTuple[];
  uptime: number | null;
}

function dayText(tuple: DayTuple, day: string): string {
  const [code, bp, downtime, incidents] = tuple;
  const parts = [`${formatUtcDay(day)}: ${BAR_LABEL[code]}`];
  if (code !== 'n') parts.push(`${formatBasisPoints(bp)} uptime`);
  if (downtime > 0) parts.push(`${pluralize(downtime, 'minute')} of downtime`);
  if (incidents > 0) parts.push(pluralize(incidents, 'incident'));
  return parts.join(', ');
}

export function UptimeBars({ name, to, days, uptime }: UptimeBarsProps) {
  const narrow = useNarrow();
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const tipId = useId();

  const dayOf = (index: number) => addUtcDays(to, index - (days.length - 1));
  const offset = narrow && !expanded ? Math.max(0, days.length - NARROW_DAYS) : 0;
  const shown = days.slice(offset);
  const withIncidents = days.filter(day => day[3] > 0).length;
  const summary = `${pluralize(days.length, 'day')}, ${formatUptimePercent(uptime)} uptime, ${pluralize(withIncidents, 'day')} with incidents`;

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = shown.length - 1;
    const current = active ?? last;
    const next =
      event.key === 'ArrowLeft'
        ? Math.max(0, current - 1)
        : event.key === 'ArrowRight'
          ? Math.min(last, current + 1)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (event.key === 'Escape') return setActive(null);
    if (next === null) return;
    event.preventDefault();
    setActive(next);
  };

  return (
    <div className="su-uptime">
      <div className="su-bars-wrap" onMouseLeave={() => setActive(null)}>
        <div
          className="su-bars"
          role="img"
          aria-label={summary}
          aria-describedby={active !== null ? tipId : undefined}
          tabIndex={0}
          onKeyDown={move}
          onFocus={() => setActive(value => value ?? shown.length - 1)}
          onBlur={() => setActive(null)}
        >
          {shown.map((tuple, index) => (
            <span
              key={index}
              className="su-bar"
              data-code={tuple[0]}
              data-active={active === index ? 'true' : undefined}
              aria-hidden="true"
              onMouseEnter={() => setActive(index)}
              onClick={() => setActive(value => (value === index ? null : index))}
            />
          ))}
        </div>
        {active !== null && shown[active] && (
          <div id={tipId} className="su-tip" style={{ left: `${((active + 0.5) / shown.length) * 100}%` }}>
            {dayText(shown[active], dayOf(offset + active))}
          </div>
        )}
      </div>
      <div className="su-uptime-meta">
        <span>{formatUptimePercent(uptime)} uptime</span>
        {narrow && days.length > NARROW_DAYS && (
          <button
            type="button"
            className="su-link-button"
            onClick={() => {
              setExpanded(value => !value);
              setActive(null);
            }}
          >
            {expanded ? `Show ${NARROW_DAYS} days` : `Show ${days.length} days`}
          </button>
        )}
      </div>
      <table className="su-sr-only">
        <caption>{`Daily status for ${name}`}</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Status</th>
            <th scope="col">Uptime</th>
            <th scope="col">Downtime minutes</th>
            <th scope="col">Incidents</th>
          </tr>
        </thead>
        <tbody>
          {days.map((tuple, index) => (
            <tr key={index}>
              <th scope="row">{formatUtcDay(dayOf(index))}</th>
              <td>{BAR_LABEL[tuple[0]]}</td>
              <td>{tuple[0] === 'n' ? 'No data' : formatBasisPoints(tuple[1])}</td>
              <td>{tuple[2]}</td>
              <td>{tuple[3]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
