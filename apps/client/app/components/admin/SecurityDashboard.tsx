import { useState, type ReactNode } from 'react';
import { Box, Button, Stack, Typography } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import { SETTING_TABS } from '@bike4mind/common';
import ContextHelpButton from '@client/app/components/help/ContextHelpButton';
import {
  useSecurityDashboardCloud,
  useSecurityDashboardProwler,
  useSecurityDashboardWeb,
} from '@client/app/hooks/data/admin';
import { WafTrafficOverview } from './SecurityDashboard/WafTrafficOverview';
import ActiveDefenseTab from './SecurityDashboard/ActiveDefenseTab';
import { AbuseControlsView } from './SecurityDashboard/AbuseControlsView';
import { CloudScanRequestProvider } from './SecurityDashboard/CloudScanRequest';
import { IncidentView } from './SecurityDashboard/IncidentView';
import { ProwlerScanRequestProvider } from './SecurityDashboard/ProwlerScanRequest';
import { LastRunFact, ScanFact, ScanPanelHeader, WeeklyScheduleToggle } from './SecurityDashboard/ScanPanelHeader';
import { RunScanControl, useScanRunners, type ScanRunner } from './SecurityDashboard/scanRunners';
import { ScanSummaryTable } from './SecurityDashboard/ScanSummaryTable';
import { SecurityFindingsTable, type SecurityFindingRow } from './SecurityDashboard/SecurityFindingsTable';
import { countSeverities, SEVERITY_LEVELS, SeverityPills } from './SecurityDashboard/SeverityPills';
import { useSecurityDashboardSearch } from './SecurityDashboard/useSecurityDashboardSearch';
import { SECURITY_VIEWS, type SecurityScan, type SecurityView } from './securityDashboardSearch';
import {
  AdminPageHeader,
  AdminPermissionAction,
  EmptyState,
  ErrorState,
  LoadingState,
  SectionCard,
  UpdatingBar,
  ViewTabs,
  type ViewTab,
} from './shared';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import {
  ADMIN_SETTINGS_SECTION_PARAM,
  ADMIN_SETTINGS_TAB_SLUG,
  adminSearchForTab,
  type AdminSearch,
} from './adminTabParams';

type PanelProps = { runner: ScanRunner };

/** The findings card of a scan panel, with an updating bar floating above it while it refetches. */
function FindingsCard({
  title,
  action,
  updating,
  updatingTestId,
  children,
}: {
  title: string;
  action?: ReactNode;
  updating: boolean;
  updatingTestId: string;
  children: ReactNode;
}) {
  return (
    <Box sx={{ position: 'relative' }}>
      <UpdatingBar active={updating} testId={updatingTestId} placement="overlay" />
      <SectionCard title={title} action={action} body="custom">
        {children}
      </SectionCard>
    </Box>
  );
}

function NoScanRecorded({ title, onRefresh, testId }: { title: string; onRefresh: () => void; testId: string }) {
  return (
    <EmptyState
      title={title}
      description="Its findings appear here after the first run."
      action={
        <Button variant="outlined" color="neutral" onClick={onRefresh} data-testid={testId}>
          Check again
        </Button>
      }
    />
  );
}

/** Where a cloud finding was found; the drawer already shows its title, severity and guidance. */
function FindingResource({
  finding,
}: {
  finding: SecurityFindingRow & { metadata?: { region?: string; resourceArn?: string } };
}) {
  const { region, resourceArn } = finding.metadata ?? {};
  if (!region && !resourceArn) return null;
  return (
    <Stack gap={0.5} sx={{ minWidth: 0 }}>
      {region && (
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted' }}>
          Region {region}
        </Typography>
      )}
      {resourceArn && (
        <Typography level="body-sm" sx={{ color: 'admin.inkMuted', fontFamily: 'code', overflowWrap: 'anywhere' }}>
          {resourceArn}
        </Typography>
      )}
    </Stack>
  );
}

const WebScanPanel = ({ runner }: PanelProps) => {
  const { data: snapshot, isLoading, isFetching, isError, refetch } = useSecurityDashboardWeb();
  const findings = snapshot?.findings ?? [];

  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="security-dashboard-web-tab">
      <Stack gap={1.5}>
        <ScanPanelHeader
          title="Website"
          testId="security-scans-web-header"
          action={<RunScanControl runner={runner} placement="panel" testId="web-security-run-scan" />}
        >
          {snapshot && (
            <>
              <SeverityPills
                counts={countSeverities(findings)}
                levels={SEVERITY_LEVELS}
                emptyLabel="No findings"
                emptyLevel="body-sm"
                testId="web-security-findings-summary"
              />
              <LastRunFact at={snapshot.checkedAt} testId="web-security-last-run" />
            </>
          )}
        </ScanPanelHeader>
        <WeeklyScheduleToggle scanType="web" testId="web-security-schedule-toggle" />
      </Stack>
      {snapshot ? (
        <FindingsCard
          title={`Findings (${findings.length})`}
          updating={isFetching}
          updatingTestId="security-scans-web-updating"
        >
          <SecurityFindingsTable rows={findings} testId="web-security" framed={false} onRetry={() => void refetch()} />
        </FindingsCard>
      ) : isLoading ? (
        <LoadingState label="Loading website scan" testId="security-scans-web-loading" />
      ) : isError ? (
        <ErrorState message="Could not load the website security scan." onRetry={() => void refetch()} />
      ) : (
        <NoScanRecorded
          title="No website scan recorded yet"
          onRefresh={() => void refetch()}
          testId="web-security-refresh-btn"
        />
      )}
    </Stack>
  );
};

const CloudBaselinePanel = ({ runner }: PanelProps) => {
  const { data: snapshot, isLoading, isFetching, refetch } = useSecurityDashboardCloud();
  const findings = snapshot?.findings ?? [];

  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="security-dashboard-cloud-tab">
      <Stack gap={1.5}>
        <ScanPanelHeader
          title="Cloud baseline"
          testId="security-scans-cloud-header"
          action={<RunScanControl runner={runner} placement="panel" testId="cloud-security-run-scan" />}
        >
          {snapshot && (
            <>
              <SeverityPills
                counts={countSeverities(findings)}
                levels={SEVERITY_LEVELS}
                emptyLabel="No findings"
                emptyLevel="body-sm"
                testId="cloud-security-findings-summary"
              />
              <ScanFact data-testid="cloud-security-score">Score {snapshot.score} / 100</ScanFact>
              <LastRunFact at={snapshot.checkedAt} testId="cloud-security-last-run" />
            </>
          )}
        </ScanPanelHeader>
        <WeeklyScheduleToggle scanType="cloud" testId="cloud-security-schedule-toggle" />
      </Stack>
      {snapshot ? (
        <FindingsCard
          title={`Findings (${findings.length})`}
          updating={isFetching}
          updatingTestId="security-scans-cloud-updating"
        >
          <SecurityFindingsTable
            rows={findings}
            testId="cloud-security"
            framed={false}
            onRetry={() => void refetch()}
            renderDetail={finding => <FindingResource finding={finding} />}
          />
        </FindingsCard>
      ) : isLoading ? (
        <LoadingState label="Loading cloud baseline" testId="security-scans-cloud-loading" />
      ) : (
        <NoScanRecorded
          title="No cloud baseline scan recorded yet"
          onRefresh={() => void refetch()}
          testId="cloud-security-refresh-btn"
        />
      )}
    </Stack>
  );
};

const ProwlerPanel = ({ runner }: PanelProps) => {
  const { data: snapshot, isLoading, isFetching, isError, refetch } = useSecurityDashboardProwler();
  const [showAll, setShowAll] = useState(false);
  const findings = snapshot?.findings ?? [];
  const urgent = findings.filter(finding => finding.severity === 'critical' || finding.severity === 'high');
  const hiddenCount = findings.length - urgent.length;

  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="security-dashboard-prowler-tab">
      <ScanPanelHeader
        title="Prowler"
        testId="security-scans-prowler-header"
        action={<RunScanControl runner={runner} placement="panel" testId="prowler-run-scan" />}
      >
        {snapshot && (
          <>
            <SeverityPills
              counts={countSeverities(findings)}
              levels={SEVERITY_LEVELS}
              emptyLabel="No findings"
              emptyLevel="body-sm"
              testId="prowler-findings-summary"
            />
            <ScanFact data-testid="prowler-score">Score {snapshot.score} / 100</ScanFact>
            <LastRunFact at={snapshot.checkedAt} testId="prowler-last-run" />
          </>
        )}
        {runner.queued ? (
          <ScanFact data-testid="prowler-queued">Queued. Results arrive in about 10 minutes.</ScanFact>
        ) : (
          <ScanFact>Runs when started from this page.</ScanFact>
        )}
      </ScanPanelHeader>
      {isLoading ? (
        <LoadingState label="Loading Prowler audit" testId="security-scans-prowler-loading" />
      ) : snapshot ? (
        <FindingsCard
          title={showAll ? `Findings (${findings.length})` : `Critical and high findings (${urgent.length})`}
          updating={isFetching}
          updatingTestId="security-scans-prowler-updating"
          action={
            hiddenCount > 0 && (
              <Button
                variant="plain"
                color="neutral"
                size="sm"
                onClick={() => setShowAll(previous => !previous)}
                data-testid="prowler-toggle-show-all-btn"
              >
                {showAll ? 'Show critical and high only' : `Show ${hiddenCount} more (medium and low)`}
              </Button>
            )
          }
        >
          <SecurityFindingsTable
            rows={showAll ? findings : urgent}
            testId="prowler"
            framed={false}
            onRetry={() => void refetch()}
            renderDetail={finding => <FindingResource finding={finding} />}
          />
        </FindingsCard>
      ) : isError ? (
        <ErrorState message="Could not load the Prowler audit." onRetry={() => void refetch()} />
      ) : (
        <NoScanRecorded
          title="No Prowler audit recorded yet"
          onRefresh={() => void refetch()}
          testId="prowler-refresh-btn"
        />
      )}
    </Stack>
  );
};

const SCAN_LABELS: Readonly<Record<SecurityScan, string>> = {
  web: 'Website',
  cloud: 'Cloud baseline',
  prowler: 'Prowler',
  'active-defense': 'Active defense',
};

const ScanPanel = ({ scan, runner }: { scan: SecurityScan; runner: ScanRunner }) => {
  switch (scan) {
    case 'web':
      return <WebScanPanel runner={runner} />;
    case 'cloud':
      return <CloudBaselinePanel runner={runner} />;
    case 'prowler':
      return <ProwlerPanel runner={runner} />;
    case 'active-defense':
      return <ActiveDefenseTab runner={runner} />;
  }
};

/** The scans table, then the panel of the scan whose row is selected. */
export const ScansView = ({ scan, onSelectScan }: { scan: SecurityScan; onSelectScan(scan: SecurityScan): void }) => {
  const runners = useScanRunners();
  return (
    <Stack gap={ADMIN_REGION_GAP} data-testid="security-scans-view">
      <ScanSummaryTable activeScan={scan} onSelect={onSelectScan} runners={runners} />
      <Box role="region" aria-label={`${SCAN_LABELS[scan]} scan`} data-testid={`security-scans-${scan}-panel`}>
        <ScanPanel scan={scan} runner={runners[scan]} />
      </Box>
    </Stack>
  );
};

const VIEW_TABS: readonly ViewTab[] = [
  { id: 'incident', label: 'Incident' },
  { id: 'firewall', label: 'Firewall' },
  { id: 'scans', label: 'Scans' },
  { id: 'abuse-controls', label: 'Abuse controls' },
];

const isSecurityView = (id: string): id is SecurityView => SECURITY_VIEWS.some(view => view === id);

const SecurityDashboardContent: React.FC = () => {
  const { view, scan, setView, setScan } = useSecurityDashboardSearch();
  const navigate = useNavigate();
  // Navigate with the slug rather than setting the tab store: the store-to-URL mirror would drop the section.
  const openSecuritySettings = () =>
    navigate({
      to: '/admin',
      search: (previous: AdminSearch) => ({
        ...adminSearchForTab(previous, ADMIN_SETTINGS_TAB_SLUG),
        [ADMIN_SETTINGS_SECTION_PARAM]: SETTING_TABS.SECURITY.id,
      }),
    });

  return (
    <Stack gap={ADMIN_REGION_GAP} sx={{ minWidth: 0 }} data-testid="security-dashboard-root">
      <AdminPageHeader
        title="Security"
        description="Live incident signals, firewall traffic, scan results and every abuse control."
        actions={
          <>
            {/* Same permission as the Settings tab it opens (adminTabPermissions). */}
            <AdminPermissionAction requirement="settings:manage">
              {blocked => (
                <Button
                  disabled={blocked}
                  variant="outlined"
                  color="neutral"
                  onClick={() => void openSecuritySettings()}
                  data-testid="security-dashboard-settings-btn"
                >
                  Security settings
                </Button>
              )}
            </AdminPermissionAction>
            <ContextHelpButton helpId="admin/security-dashboard" tooltipText="Security dashboard help" />
          </>
        }
      />
      <ViewTabs
        views={VIEW_TABS}
        activeId={view}
        onSelect={id => {
          if (isSecurityView(id)) setView(id);
        }}
        aria-label="Security views"
        data-testid="security-dashboard-views"
      />
      {view === 'incident' && <IncidentView />}
      {view === 'firewall' && (
        <Box data-testid="security-firewall-view">
          <WafTrafficOverview isActive />
        </Box>
      )}
      {view === 'scans' && <ScansView scan={scan} onSelectScan={setScan} />}
      {view === 'abuse-controls' && <AbuseControlsView />}
    </Stack>
  );
};

const SecurityDashboard: React.FC = () => (
  <ProwlerScanRequestProvider>
    <CloudScanRequestProvider>
      <SecurityDashboardContent />
    </CloudScanRequestProvider>
  </ProwlerScanRequestProvider>
);

export default SecurityDashboard;
