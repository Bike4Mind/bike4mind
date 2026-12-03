import React, { useEffect } from 'react';
import { Stack, Tabs, TabList, Tab, TabPanel } from '@mui/joy';
import { MarginDashboard } from './components/MarginDashboard';
import { UsageDashboard } from './components/UsageDashboard';
import { PlatformUsageDashboard } from './components/PlatformUsageDashboard';
import { SideAppsDashboard } from './components/SideAppsDashboard';
import { ElevenLabsDashboard } from './components/ElevenLabsDashboard';
import { CreditHolderType, isFullAdmin } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import { TransactionLedger } from './components/TransactionLedger';
import { CreditAdjustmentsAuditLink } from './components/CreditAdjustmentsAuditLink';
import { UserCreditsManager } from './components/UserCreditsManager';
import ContextHelpButton from '@client/app/components/help/ContextHelpButton';
import { useCreditAnalysisStore, type CreditAnalysisTab } from './store';
import { AdminPageHeader } from '../shared';
import { ADMIN_REGION_GAP, adminTabStrip } from '../shared/adminStyles';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { CreditEconomy } from './components/CreditEconomy';
import { creditTabSearchValue, parseCreditTab } from './creditTabSearch';

// User credits reads /api/users and Org usage and Ledger pick an org through /api/organizations; both scope a
// delegate to their own reach, and the User credits adjust dialog is the full-admin path. Delegates land on Economy.
const FULL_ADMIN_CREDIT_TABS: ReadonlySet<CreditAnalysisTab> = new Set(['users', 'org-usage', 'ledger']);

export const CreditAnalyticsTab: React.FC = () => {
  const activeTab = useCreditAnalysisStore(state => state.activeTab);
  const setActiveTab = useCreditAnalysisStore(state => state.setActiveTab);
  const search = useSearch({ strict: false });
  const navigate = useNavigate();
  const linkedTab = parseCreditTab(search.creditTab);
  const { currentUser } = useUser();
  const showFullAdminTabs = isFullAdmin(currentUser);
  const requestedTab = search.creditView === 'economy' ? 'economy' : (linkedTab ?? activeTab);
  const selectedTab = !showFullAdminTabs && FULL_ADMIN_CREDIT_TABS.has(requestedTab) ? 'economy' : requestedTab;

  useEffect(() => {
    if (linkedTab) setActiveTab(linkedTab);
  }, [linkedTab, setActiveTab]);

  return (
    <Stack gap={ADMIN_REGION_GAP} sx={{ minWidth: 0 }}>
      <AdminPageHeader
        title="Credits"
        description="Balances, margins and credit usage across the platform."
        actions={<ContextHelpButton helpId="admin/credit-analytics" tooltipText="Credit analytics help" />}
      />
      <Tabs
        value={selectedTab}
        onChange={(_, value) => {
          setActiveTab(value as CreditAnalysisTab);
          void navigate({
            to: '/admin',
            replace: true,
            search: previous => ({
              ...previous,
              creditView: value === 'economy' ? 'economy' : undefined,
              creditTab: creditTabSearchValue(value as CreditAnalysisTab),
            }),
          });
        }}
        sx={{ minWidth: 0, gap: ADMIN_REGION_GAP }}
      >
        <TabList sx={adminTabStrip}>
          <Tab value="economy" data-testid="credit-analysis-economy-tab">
            Economy
          </Tab>
          {showFullAdminTabs && (
            <Tab value="users" data-testid="credit-analysis-users-tab">
              User credits
            </Tab>
          )}

          <Tab value="margins" data-testid="credit-analysis-margins-tab">
            Margins
          </Tab>
          {showFullAdminTabs && (
            <Tab value="org-usage" data-testid="credit-analysis-org-usage-tab">
              Org usage
            </Tab>
          )}
          <Tab value="api-usage" data-testid="credit-analysis-api-usage-tab">
            API usage
          </Tab>
          <Tab value="side-apps" data-testid="credit-analysis-side-apps-tab">
            Side apps
          </Tab>
          <Tab value="elevenlabs" data-testid="credit-analysis-elevenlabs-tab">
            ElevenLabs
          </Tab>
          {showFullAdminTabs && (
            <Tab value="ledger" data-testid="credit-analysis-ledger-tab">
              Ledger
            </Tab>
          )}
          <Tab value="adjustments" data-testid="credit-analysis-adjustments-tab">
            Adjustments
          </Tab>
        </TabList>

        <TabPanel value="economy" sx={{ p: 0 }}>
          <CreditEconomy />
        </TabPanel>
        {showFullAdminTabs && (
          <TabPanel value="users" sx={{ p: 0 }}>
            <UserCreditsManager />
          </TabPanel>
        )}

        <TabPanel value="margins" sx={{ p: 0 }}>
          <MarginDashboard />
        </TabPanel>

        {showFullAdminTabs && (
          <TabPanel value="org-usage" sx={{ p: 0 }}>
            <UsageDashboard ownerType={CreditHolderType.Organization} />
          </TabPanel>
        )}

        <TabPanel value="api-usage" sx={{ p: 0 }}>
          <PlatformUsageDashboard />
        </TabPanel>

        <TabPanel value="side-apps" sx={{ p: 0 }}>
          <SideAppsDashboard />
        </TabPanel>

        <TabPanel value="elevenlabs" sx={{ p: 0 }}>
          <ElevenLabsDashboard />
        </TabPanel>

        {showFullAdminTabs && (
          <TabPanel value="ledger" sx={{ p: 0 }}>
            <TransactionLedger />
          </TabPanel>
        )}

        <TabPanel value="adjustments" sx={{ p: 0 }}>
          <CreditAdjustmentsAuditLink />
        </TabPanel>
      </Tabs>
    </Stack>
  );
};

export default CreditAnalyticsTab;
