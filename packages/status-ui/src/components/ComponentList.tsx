import {
  classifyLink,
  type MergedComponent,
  type PublicSummary,
  type PublicUptime,
  type VendorIndicator,
} from '@bike4mind/common/status';
import { formatWithUtc } from '../format';
import { StatePill } from './StatePill';
import { UptimeBars } from './UptimeBars';

export const AUTOMATED_SENTENCE = 'Automated monitoring detected an issue. The team has been notified.';
export const NOT_MONITORED_TEXT = 'Not monitored automatically';

const INDICATOR_LABEL: Record<VendorIndicator, string> = {
  none: 'no issues',
  minor: 'minor issues',
  major: 'major issues',
  critical: 'critical issues',
  unknown: 'status unknown',
};

type Row = MergedComponent | MergedComponent['children'][number];

function VendorInfo({ row, linkHosts }: { row: Row; linkHosts: readonly string[] }) {
  if (!row.vendor) return null;
  const upstream = row.vendor.upstream;
  const decision = classifyLink(row.vendor.statusPageUrl, { linkHosts });
  return (
    <p className="su-muted">
      {upstream ? `Reported by vendor: ${INDICATOR_LABEL[upstream.indicator]}.` : 'No vendor report yet.'}{' '}
      {decision.allowed ? (
        <a href={decision.href} rel="noopener noreferrer nofollow" target="_blank">
          Vendor status page ({decision.host})
        </a>
      ) : null}
    </p>
  );
}

function ComponentRow({
  row,
  uptime,
  linkHosts,
}: {
  row: Row;
  uptime: PublicUptime | null;
  linkHosts: readonly string[];
}) {
  const entry = row.monitoring === 'probed' ? uptime?.components.find(item => item.slug === row.slug) : undefined;
  const children = 'children' in row ? row.children : [];
  const outage = row.state === 'partial_outage' || row.state === 'major_outage';
  return (
    <li className="su-row" data-state={row.state}>
      <div className="su-row-head">
        <span className="su-row-name">{row.name}</span>
        <StatePill state={row.state} />
      </div>
      {row.description && <p className="su-muted">{row.description}</p>}
      {row.staleAsOf && row.state !== 'unknown' && (
        <p className="su-muted">Last known state, as of {formatWithUtc(row.staleAsOf)}</p>
      )}
      {row.maintenance && (
        <p className="su-maintenance">Maintenance in progress until {formatWithUtc(row.maintenance.endsAt)}</p>
      )}
      {row.monitoring === 'manual' && <p className="su-muted">{NOT_MONITORED_TEXT}</p>}
      {row.autoDetected && outage && <p className="su-auto">{AUTOMATED_SENTENCE}</p>}
      <VendorInfo row={row} linkHosts={linkHosts} />
      {entry && uptime && <UptimeBars name={row.name} to={uptime.to} days={entry.days} uptime={entry.uptime} />}
      {children.length > 0 && (
        <ul className="su-children">
          {children.map(child => (
            <ComponentRow key={child.slug} row={child} uptime={uptime} linkHosts={linkHosts} />
          ))}
        </ul>
      )}
    </li>
  );
}

export function ComponentGroups({
  groups,
  components,
  uptime,
  linkHosts,
}: {
  groups: PublicSummary['groups'];
  components: readonly MergedComponent[];
  uptime: PublicUptime | null;
  linkHosts: readonly string[];
}) {
  const known = new Set(groups.map(group => group.slug));
  const ordered = [...groups].sort((a, b) => a.order - b.order);
  const sections = [
    ...ordered.map(group => ({
      slug: group.slug,
      name: group.name,
      rows: components.filter(c => c.group === group.slug),
    })),
    { slug: 'other', name: 'Other', rows: components.filter(c => !known.has(c.group)) },
  ].filter(section => section.rows.length > 0);
  return (
    <>
      {sections.map(section => (
        <section key={section.slug} className="su-section" aria-labelledby={`su-group-${section.slug}`}>
          <h2 id={`su-group-${section.slug}`}>{section.name}</h2>
          <ul className="su-rows">
            {[...section.rows]
              .sort((a, b) => a.order - b.order)
              .map(row => (
                <ComponentRow key={row.slug} row={row} uptime={uptime} linkHosts={linkHosts} />
              ))}
          </ul>
        </section>
      ))}
    </>
  );
}
