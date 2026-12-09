import { useMemo } from 'react';
import { isHttpOrHttpsUrl, type MergedIncident } from '@bike4mind/common/status';
import type { StatusDataSource } from './dataSource';
import { useStatusData, type StatusData } from './useStatusData';
import { ComponentGroups } from './components/ComponentList';
import { EcosystemSection } from './components/Ecosystem';
import { StatusErrorBoundary } from './components/ErrorBoundary';
import { Footer } from './components/Footer';
import { Headline } from './components/Headline';
import { HistoryPage } from './components/HistoryPage';
import { IncidentPage, NotFound } from './components/IncidentPage';
import { IncidentCard, MoreActive, PastIncidents } from './components/Incidents';
import { ProductPage } from './components/ProductPage';
import { NavigationContext, defaultHrefFor, type StatusNavigation, type StatusRoute } from './components/Link';

export interface StatusPageProps {
  dataSource: StatusDataSource;
  route?: StatusRoute;
  navigation?: StatusNavigation;
  /** Omit to follow prefers-color-scheme. */
  mode?: 'light' | 'dark';
  /** Where incident permalinks live, without a trailing slash. */
  permalinkBase: string;
}

const noNames: ReadonlyMap<string, string> = new Map();

function PageBody({
  dataSource,
  route,
  permalinkBase,
  data: { settled, state, merged, now },
}: Required<Pick<StatusPageProps, 'dataSource' | 'route' | 'permalinkBase'>> & { data: StatusData }) {
  const summary = state.summary;
  const policy = useMemo(
    () => ({ linkHosts: summary?.page.linkHosts ?? [], supportEmail: summary?.page.supportEmail ?? null }),
    [summary]
  );
  const names = useMemo(() => {
    if (!summary) return noNames;
    return new Map(summary.components.flatMap(row => [row, ...row.children]).map(row => [row.slug, row.name] as const));
  }, [summary]);

  const incidentsOnly = (kind: MergedIncident['kind']) => merged.incidents.filter(incident => incident.kind === kind);
  const activeIncidents = incidentsOnly('incident').filter(incident => incident.active);
  const maintenanceNow = incidentsOnly('maintenance').filter(incident => incident.active);
  const upcoming = incidentsOnly('maintenance')
    .filter(
      incident =>
        incident.status === 'scheduled' &&
        !incident.active &&
        incident.scheduledStartAt !== null &&
        Date.parse(incident.scheduledStartAt) > now
    )
    .sort((a, b) => Date.parse(a.scheduledStartAt ?? '') - Date.parse(b.scheduledStartAt ?? ''));

  const title = summary?.page.title ?? 'Status';
  const appUrl = summary && isHttpOrHttpsUrl(summary.page.appUrl) ? summary.page.appUrl : null;

  return (
    <>
      <header className="su-header">
        <h1>{title}</h1>
        {appUrl && <a href={appUrl}>Open the app</a>}
      </header>
      <main className="su-main" aria-busy={!settled}>
        {!settled ? (
          <p className="su-muted">Loading status</p>
        ) : (
          <>
            <Headline merged={merged} />
            {route.name === 'overview' && (
              <>
                {activeIncidents.length > 0 && (
                  <section className="su-section" aria-labelledby="su-active-title">
                    <h2 id="su-active-title">Active incidents</h2>
                    {activeIncidents.map(incident => (
                      <IncidentCard key={incident.id} incident={incident} names={names} policy={policy} />
                    ))}
                    {summary && <MoreActive count={summary.moreActiveIncidents} />}
                  </section>
                )}
                {(maintenanceNow.length > 0 || upcoming.length > 0) && (
                  <section className="su-section" aria-labelledby="su-maint-title">
                    <h2 id="su-maint-title">Maintenance</h2>
                    {[...maintenanceNow, ...upcoming].map(incident => (
                      <IncidentCard key={incident.id} incident={incident} names={names} policy={policy} />
                    ))}
                  </section>
                )}
                {summary && (
                  <ComponentGroups
                    groups={summary.groups}
                    components={merged.components}
                    uptime={state.uptime}
                    linkHosts={policy.linkHosts}
                  />
                )}
                <EcosystemSection source={dataSource} names={names} linkHosts={policy.linkHosts} now={now} />
                <PastIncidents
                  incidents={merged.incidents}
                  now={now}
                  historyAvailable={state.incidentsIndex !== null}
                />
              </>
            )}
            {route.name === 'history' && <HistoryPage source={dataSource} index={state.incidentsIndex} now={now} />}
            {route.name === 'incident' && (
              <IncidentPage
                source={dataSource}
                id={route.id}
                names={names}
                policy={policy}
                permalinkBase={permalinkBase}
              />
            )}
            {route.name === 'product' && (
              <ProductPage
                source={dataSource}
                slug={route.slug}
                components={merged.components}
                incidents={merged.incidents}
                linkHosts={policy.linkHosts}
                now={now}
              />
            )}
            {route.name === 'not-found' && <NotFound what="Page" />}
          </>
        )}
      </main>
      <Footer
        probesAsOf={summary?.probesAsOf ?? null}
        probesTrigger={summary?.probesTrigger ?? null}
        fileUrl={dataSource.fileUrl}
      />
    </>
  );
}

export function StatusPage({
  dataSource,
  route = { name: 'overview' },
  navigation,
  mode,
  permalinkBase,
}: StatusPageProps) {
  const nav = useMemo(() => navigation ?? { hrefFor: defaultHrefFor }, [navigation]);
  return (
    <NavigationContext.Provider value={nav}>
      <div className="status-ui" data-theme={mode}>
        <StatusErrorBoundary source={dataSource}>
          <ConnectedPage dataSource={dataSource} route={route} permalinkBase={permalinkBase} />
        </StatusErrorBoundary>
      </div>
    </NavigationContext.Provider>
  );
}

// The data hook lives under the boundary, so a throw while merging lands in its fallback.
function ConnectedPage(props: Required<Pick<StatusPageProps, 'dataSource' | 'route' | 'permalinkBase'>>) {
  const data = useStatusData(props.dataSource);
  return <PageBody {...props} data={data} />;
}
