import AdminSettingsTab from '@client/app/components/admin/AdminSettingsTab';
import FeedbackTab from '@client/app/components/admin/Feedback';
import AdminFilesTab from '@client/app/components/admin/FilesTab';
import WorldTimeTab from '@client/app/components/admin/WorldTime';
import SystemPromptsTab from '@client/app/components/admin/SystemPromptsTab';
import ManageGearsTab from '@client/app/components/admin/ManageGearsTab';
import EmailVerificationTab from '@client/app/components/admin/EmailVerificationTab';
import AdminSystemHealthTab from '@client/app/components/admin/AdminSystemHealthTab';
import { useUser } from '@client/app/contexts/UserContext';
import { Box, TabPanel, Tabs } from '@mui/joy';
import { lazy, useCallback } from 'react';
import { useShallow } from 'zustand/react/shallow';
import SessionContainer from '@client/app/components/Session/SessionContainer';
import { NotebookFilepondProvider } from '@client/app/components/Session/NotebookFilepondProvider';
import { ArtifactViewerAvailableProvider } from '@client/app/components/Session/ArtifactViewerContext';
import { useGetSession } from '@client/app/hooks/data/sessions';
import { useAdminChatLayout } from './useAdminChatLayout';
import { useAdminAssistantSession } from './useAdminAssistantSession';
import { AdminAssistantNewConversationButton } from './AdminAssistantNewConversationButton';
import { useAdminAssistantChatContext } from './useAdminAssistantChatContext';
import ModalsAdminTab from './AdminModalTab';
import EmbedKeysTab from './EmbedKeysTab';
import AdminWhatsNewModalsTab from './AdminWhatsNewModalsTab';
import AdminReleaseNotesTab from './ReleaseNotes/AdminReleaseNotesTab';
import UsersTab from './Users';
import dynamic from 'next/dynamic';
import AdminSubscriptions from './Subscriptions';
import AdminRevenue from './Revenue';
import OrganizationsTab from './OrganizationsTab';
import CreditAnalyticsTab from './CreditAnalysis';
import { ModelLogsTab } from './ModelLogsTab';
import IdentityProvidersTab from './IdentityProvidersTab';
import ModelsShell from './Models/ModelsShell';
import RapidReplyTab from './RapidReplyTab';
import VoiceSettingsTab from './VoiceSettingsTab';
import DocumentationTab from './DocumentationTab';
import KnowledgeModal from '../Knowledge/KnowledgeModal';
import { AdminCommandPalette } from './shared/AdminCommandPalette';
import { AccessReviewOverdueBanner } from './AccessReview/AccessReviewOverdueBanner';
import { openHelpPanel } from '@client/app/hooks/useHelpPanel';
import ToolDefinitionsTab from './ToolDefinitionsTab';
import EmailMarketingTab from './EmailMarketingTab';
import SystemSecretsTab from './SystemSecretsTab';
import ApiReferenceTab from './ApiReferenceTab';
import ApiCookbookTab from './ApiCookbookTab';
import { AdminTab } from './adminSidebarConfig';
import { canRenderAdminTab } from './adminTabRenderability';
import { useAdminTabUrlSync } from './useAdminTabUrlSync';
import { useAdminModal } from './useAdminModal';
import { useRecordAdminTabVisit } from './Dashboard/useRecordAdminTabVisit';
import { UndoToastProvider } from './shared/UndoToast';
import { adminPageFrame } from './shared/adminStyles';

export { AdminTab } from './adminSidebarConfig';

const AdminDashboardTab = dynamic(() => import('./AdminDashboardTab'), { ssr: false });
const SpacesTab = dynamic(() => import('./Spaces/SpacesTab'), { ssr: false });
const AiOperationsTab = dynamic(() => import('./AiOperationsTab'), { ssr: false });

const WebhookAuditLogsTab = dynamic(() => import('./WebhookAuditLogs'), { ssr: false });
const AuditLogTab = dynamic(() => import('./AuditLog'), { ssr: false });
const AccessReviewTab = dynamic(() => import('./AccessReview'), { ssr: false });
const SpendExplorerTab = dynamic(() => import('./SpendExplorer'), { ssr: false });
const ApprovalsTab = dynamic(() => import('./Approvals'), { ssr: false });
const RolesTab = dynamic(() => import('./Roles'), { ssr: false });

// The shell gives every tab panel the page frame. A panel carrying this attribute pads itself instead:
// every tab has left that list, and no new tab joins it (DESIGN_GUIDE section 3, "Page frame").
const SELF_FRAMED_ATTR = 'data-admin-self-framed';

const MigrateUsersTab = dynamic(() => import('./MigrateUsersTab'), { ssr: false });
const AgentOpsTab = dynamic(() => import('./AgentOpsTab'), { ssr: false });
const AgentExecutionsTab = dynamic(() => import('./AgentExecutionsTab'), { ssr: false });
const WaitlistTab = dynamic(() => import('./WaitlistTab'), { ssr: false });
const SignupDomainHoldsTab = dynamic(() => import('./SignupDomainHoldsTab'), { ssr: false });
const SignupRiskReviewTab = dynamic(() => import('./SignupRiskReviewTab'), { ssr: false });
const ModerationIncidentsTab = dynamic(() => import('./ModerationIncidentsTab'), { ssr: false });
const TextModerationReviewTab = dynamic(() => import('./TextModerationReviewTab'), { ssr: false });
const ShadowDetectionsTab = dynamic(() => import('./ShadowDetectionsTab'), { ssr: false });
const StripeDisputesTab = dynamic(() => import('./StripeDisputesTab'), { ssr: false });
const PaymentReviewsTab = dynamic(() => import('./PaymentReviewsTab'), { ssr: false });
const OAuthClientsTab = dynamic(() => import('./OAuthClientsTab'), { ssr: false });
const PreferenceArenaTab = dynamic(() => import('./PreferenceArenaTab'), { ssr: false });
const AdminGrowthPricingTab = dynamic(() => import('./AdminGrowthPricingTab'), { ssr: false });
const ModelMetricsTab = dynamic(() => import('./ModelMetrics'), { ssr: false });
const EventMetricsTab = dynamic(() => import('./EventMetrics'), { ssr: false });
const AnalyticsTab = dynamic(() => import('./Analytics'), { ssr: false });
const SecurityDashboard = dynamic(() => import('./SecurityDashboard'), { ssr: false });
const Team = lazy(() => import('./Team'));
const SlackWorkspacesTab = dynamic(() => import('./SlackWorkspacesTab'), { ssr: false });
const SlackMetricsPage = dynamic(() => import('./SlackMetrics'), { ssr: false });
const GitHubConnectionTab = dynamic(() => import('./GitHubConnectionTab'), { ssr: false });
const HelpAnalyticsTab = dynamic(() => import('./HelpAnalyticsTab'), { ssr: false });
const ContextInspectorTab = dynamic(() => import('./ContextInspectorTab'), { ssr: false });
const RetrievalRateTab = dynamic(() => import('./RetrievalRateTab'), { ssr: false });
const RateLimitsTab = dynamic(() => import('./RateLimits'), { ssr: false });
const DlqReplayTab = dynamic(() => import('./DlqReplayTab'), { ssr: false });
const FileRepairTab = dynamic(() => import('./FileRepairTab'), { ssr: false });
const ApiKeyScopePreflightTab = dynamic(() => import('./ApiKeyScopePreflightTab'), { ssr: false });
const LegacyApiKeysTab = dynamic(() => import('./LegacyApiKeysTab'), { ssr: false });
const SpendMonitorTab = dynamic(() => import('./SpendMonitorTab'), { ssr: false });
const StatusPageTab = dynamic(() => import('./StatusPageTab'), { ssr: false });
const TutorialsTab = dynamic(() => import('./TutorialsTab'), { ssr: false });
const IntegrationHealthTab = dynamic(() => import('./IntegrationHealth'), { ssr: false });
const IntegrationDemandTab = dynamic(() => import('./IntegrationDemandTab'), { ssr: false });
const SreAgentTab = dynamic(() => import('./SreAgentTab'), { ssr: false });
const PublishedArtifactsTab = dynamic(() => import('./PublishedArtifactsTab'), { ssr: false });
const PrReportTab = dynamic(() => import('./PrReport/PrReportTab'), { ssr: false });
const ArchitectureDiagramsTab = dynamic(() => import('./ArchitectureDiagramsTab'), { ssr: false });
const DependenciesTab = dynamic(() => import('./DependenciesTab'), { ssr: false });

// Re-exported for the tabs that dismiss notices; the store itself is shared with AdminLayout.
export { useAdminNotifications } from './useAdminNotifications';

interface AdminPageProps {
  /**
   * Shows the user migration feature in the Admin page
   */
  enableUserMigration?: boolean;
}

const AdminPage = ({ enableUserMigration }: AdminPageProps) => {
  const [storedActiveTab, setActiveTab] = useAdminModal(useShallow(state => [state.activeTab, state.setActiveTab]));
  const { currentUser } = useUser();

  // Selecting a tab this screen cannot draw would leave the content pane blank, so the URL sync
  // treats it as unknown and corrects the store instead.
  const isAdminTabRenderable = useCallback(
    (tab: AdminTab) =>
      canRenderAdminTab(tab, {
        user: currentUser,
        enableUserMigration,
      }),
    [currentUser, enableUserMigration]
  );

  useAdminTabUrlSync(storedActiveTab, setActiveTab, isAdminTabRenderable);
  // The sync corrects a tab this user cannot see only in an effect, so hide it meanwhile: the store
  // outlives the page, and a panel committed once would already have fired its requests.
  const activeTab =
    typeof storedActiveTab === 'number' && !isAdminTabRenderable(storedActiveTab) ? null : storedActiveTab;
  useRecordAdminTabVisit(activeTab);

  // Admin Floating Chat (docked-session floating chat pattern)
  const {
    sessionId: adminSessionId,
    startNewConversation,
    isStartingNewConversation,
  } = useAdminAssistantSession(!!currentUser?.isAdmin);
  useAdminAssistantChatContext(activeTab);
  const adminSession = useGetSession(adminSessionId);

  // Mount the assistant as the minimized pill so it is on hand without covering the page; restore on unmount
  useAdminChatLayout(!!currentUser?.isAdmin);

  return (
    <UndoToastProvider>
      <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
        <AdminCommandPalette
          enableEntitySearch={!!currentUser?.isAdmin}
          onNavigate={setActiveTab}
          canOpenTab={isAdminTabRenderable}
          onOpenHelp={openHelpPanel}
        />
        <AccessReviewOverdueBanner
          isFullAdmin={!!currentUser?.isAdmin}
          hidden={activeTab === AdminTab.AccessReview}
          onOpen={() => setActiveTab(AdminTab.AccessReview)}
        />
        <Tabs
          aria-label="Admin tabs"
          value={activeTab}
          onChange={(_, tab) => setActiveTab(tab)}
          orientation="vertical"
          sx={{
            flex: 1,
            minHeight: 0,
            '& > [role="tabpanel"]': { height: '100%', overflow: 'auto' },
            [`& > [role="tabpanel"]:not([${SELF_FRAMED_ATTR}])`]: adminPageFrame,
          }}
        >
          <TabPanel value={AdminTab.Dashboard}>
            {activeTab === AdminTab.Dashboard && <AdminDashboardTab onNavigate={setActiveTab} />}
          </TabPanel>
          <TabPanel value={AdminTab.AiOperations}>
            {activeTab === AdminTab.AiOperations && <AiOperationsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.Users}>{activeTab === AdminTab.Users && <UsersTab />}</TabPanel>
          <TabPanel value={AdminTab.EmailVerification}>
            {activeTab === AdminTab.EmailVerification && <EmailVerificationTab />}
          </TabPanel>
          <TabPanel value={AdminTab.GrowthPricing}>
            {activeTab === AdminTab.GrowthPricing && <AdminGrowthPricingTab />}
          </TabPanel>
          <TabPanel value={AdminTab.PreferenceArena}>
            {activeTab === AdminTab.PreferenceArena && <PreferenceArenaTab />}
          </TabPanel>
          <TabPanel value={AdminTab.AdminSettings}>
            {activeTab === AdminTab.AdminSettings && <AdminSettingsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.WorldTime}>{activeTab === AdminTab.WorldTime && <WorldTimeTab />}</TabPanel>
          <TabPanel value={AdminTab.Feedback}>{activeTab === AdminTab.Feedback && <FeedbackTab />}</TabPanel>
          <TabPanel value={AdminTab.Analytics}>{activeTab === AdminTab.Analytics && <AnalyticsTab />}</TabPanel>
          {enableUserMigration && (
            <TabPanel value={AdminTab.Migrate}>{activeTab === AdminTab.Migrate && <MigrateUsersTab />}</TabPanel>
          )}
          <TabPanel value={AdminTab.Modals}>{activeTab === AdminTab.Modals && <ModalsAdminTab />}</TabPanel>
          <TabPanel value={AdminTab.WhatsNewModals}>
            {activeTab === AdminTab.WhatsNewModals && <AdminWhatsNewModalsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ReleaseNotes}>
            {activeTab === AdminTab.ReleaseNotes && <AdminReleaseNotesTab />}
          </TabPanel>
          <TabPanel value={AdminTab.Files}>{activeTab === AdminTab.Files && <AdminFilesTab />}</TabPanel>
          <TabPanel value={AdminTab.Documentation}>
            {activeTab === AdminTab.Documentation && <DocumentationTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ApiReference}>
            {activeTab === AdminTab.ApiReference && <ApiReferenceTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ArchitectureDiagrams}>
            {activeTab === AdminTab.ArchitectureDiagrams && <ArchitectureDiagramsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.Dependencies}>
            {activeTab === AdminTab.Dependencies && <DependenciesTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ApiCookbook}>{activeTab === AdminTab.ApiCookbook && <ApiCookbookTab />}</TabPanel>
          <TabPanel value={AdminTab.Waitlist}>{activeTab === AdminTab.Waitlist && <WaitlistTab />}</TabPanel>
          <TabPanel value={AdminTab.SignupDomainHolds}>
            {activeTab === AdminTab.SignupDomainHolds && <SignupDomainHoldsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SignupRiskReview}>
            {activeTab === AdminTab.SignupRiskReview && <SignupRiskReviewTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ModerationIncidents}>
            {activeTab === AdminTab.ModerationIncidents && <ModerationIncidentsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.TextModerationReview}>
            {activeTab === AdminTab.TextModerationReview && <TextModerationReviewTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ShadowDetections}>
            {activeTab === AdminTab.ShadowDetections && <ShadowDetectionsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.StripeDisputes}>
            {activeTab === AdminTab.StripeDisputes && <StripeDisputesTab />}
          </TabPanel>
          <TabPanel value={AdminTab.PaymentReviews}>
            {activeTab === AdminTab.PaymentReviews && <PaymentReviewsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.Revenue}>{activeTab === AdminTab.Revenue && <AdminRevenue />}</TabPanel>
          <TabPanel value={AdminTab.Subscriptions}>
            {activeTab === AdminTab.Subscriptions && <AdminSubscriptions />}
          </TabPanel>
          <TabPanel value={AdminTab.Organizations}>
            {activeTab === AdminTab.Organizations && <OrganizationsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.Spaces}>{activeTab === AdminTab.Spaces && <SpacesTab />}</TabPanel>
          <TabPanel value={AdminTab.CreditAnalytics}>
            {activeTab === AdminTab.CreditAnalytics && <CreditAnalyticsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SystemSecrets}>
            {activeTab === AdminTab.SystemSecrets && <SystemSecretsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ModelLogs}>{activeTab === AdminTab.ModelLogs && <ModelLogsTab />}</TabPanel>
          <TabPanel value={AdminTab.ModelMetrics}>
            {activeTab === AdminTab.ModelMetrics && <ModelMetricsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.ContextInspector}>
            {activeTab === AdminTab.ContextInspector && <ContextInspectorTab />}
          </TabPanel>
          <TabPanel value={AdminTab.RetrievalRate}>
            {activeTab === AdminTab.RetrievalRate && <RetrievalRateTab />}
          </TabPanel>
          <TabPanel value={AdminTab.EventMetrics}>
            {activeTab === AdminTab.EventMetrics && <EventMetricsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SlackMetrics}>
            {activeTab === AdminTab.SlackMetrics && <SlackMetricsPage />}
          </TabPanel>
          <TabPanel value={AdminTab.ManageGears}>{activeTab === AdminTab.ManageGears && <ManageGearsTab />}</TabPanel>
          <TabPanel value={AdminTab.SystemPrompts}>
            {activeTab === AdminTab.SystemPrompts && <SystemPromptsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.IdentityProviders}>
            {activeTab === AdminTab.IdentityProviders && <IdentityProvidersTab />}
          </TabPanel>
          <TabPanel value={AdminTab.OAuthClients}>
            {activeTab === AdminTab.OAuthClients && <OAuthClientsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.AgentOps}>{activeTab === AdminTab.AgentOps && <AgentOpsTab />}</TabPanel>
          <TabPanel value={AdminTab.AgentExecutions}>
            {activeTab === AdminTab.AgentExecutions && <AgentExecutionsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.Models}>{activeTab === AdminTab.Models && <ModelsShell />}</TabPanel>
          <TabPanel value={AdminTab.RapidReply}>{activeTab === AdminTab.RapidReply && <RapidReplyTab />}</TabPanel>
          <TabPanel value={AdminTab.VoiceSettings}>
            {activeTab === AdminTab.VoiceSettings && <VoiceSettingsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SecurityDashboard}>
            {activeTab === AdminTab.SecurityDashboard && <SecurityDashboard />}
          </TabPanel>
          <TabPanel value={AdminTab.Team}>{activeTab === AdminTab.Team && <Team />}</TabPanel>
          <TabPanel value={AdminTab.SystemHealth}>
            {activeTab === AdminTab.SystemHealth && <AdminSystemHealthTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SlackWorkspaces}>
            {activeTab === AdminTab.SlackWorkspaces && <SlackWorkspacesTab />}
          </TabPanel>
          <TabPanel value={AdminTab.EmbedKeys}>{activeTab === AdminTab.EmbedKeys && <EmbedKeysTab />}</TabPanel>
          <TabPanel value={AdminTab.ToolDefinitions}>
            {activeTab === AdminTab.ToolDefinitions && <ToolDefinitionsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.EmailMarketing}>
            {activeTab === AdminTab.EmailMarketing && <EmailMarketingTab />}
          </TabPanel>
          <TabPanel value={AdminTab.WebhookAuditLogs}>
            {activeTab === AdminTab.WebhookAuditLogs && <WebhookAuditLogsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.AuditLog}>{activeTab === AdminTab.AuditLog && <AuditLogTab />}</TabPanel>
          <TabPanel value={AdminTab.AccessReview}>
            {activeTab === AdminTab.AccessReview && <AccessReviewTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SpendExplorer}>
            {activeTab === AdminTab.SpendExplorer && <SpendExplorerTab />}
          </TabPanel>
          <TabPanel value={AdminTab.Approvals}>{activeTab === AdminTab.Approvals && <ApprovalsTab />}</TabPanel>
          <TabPanel value={AdminTab.Roles}>{activeTab === AdminTab.Roles && <RolesTab />}</TabPanel>
          <TabPanel value={AdminTab.Tutorials}>{activeTab === AdminTab.Tutorials && <TutorialsTab />}</TabPanel>
          <TabPanel value={AdminTab.GitHubConnection}>
            {activeTab === AdminTab.GitHubConnection && <GitHubConnectionTab />}
          </TabPanel>
          <TabPanel value={AdminTab.HelpAnalytics}>
            {activeTab === AdminTab.HelpAnalytics && <HelpAnalyticsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.RateLimits}>{activeTab === AdminTab.RateLimits && <RateLimitsTab />}</TabPanel>
          <TabPanel value={AdminTab.DlqReplay}>{activeTab === AdminTab.DlqReplay && <DlqReplayTab />}</TabPanel>
          <TabPanel value={AdminTab.FileRepair}>{activeTab === AdminTab.FileRepair && <FileRepairTab />}</TabPanel>
          <TabPanel value={AdminTab.ApiKeyScopePreflight}>
            {activeTab === AdminTab.ApiKeyScopePreflight && <ApiKeyScopePreflightTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SpendMonitor}>
            {activeTab === AdminTab.SpendMonitor && <SpendMonitorTab />}
          </TabPanel>
          <TabPanel value={AdminTab.LegacyApiKeys}>
            {activeTab === AdminTab.LegacyApiKeys && <LegacyApiKeysTab />}
          </TabPanel>
          <TabPanel value={AdminTab.IntegrationHealth}>
            {activeTab === AdminTab.IntegrationHealth && <IntegrationHealthTab />}
          </TabPanel>
          <TabPanel value={AdminTab.IntegrationDemand}>
            {activeTab === AdminTab.IntegrationDemand && <IntegrationDemandTab />}
          </TabPanel>
          <TabPanel value={AdminTab.SreAgent}>{activeTab === AdminTab.SreAgent && <SreAgentTab />}</TabPanel>
          <TabPanel value={AdminTab.StatusPage}>{activeTab === AdminTab.StatusPage && <StatusPageTab />}</TabPanel>
          <TabPanel value={AdminTab.PublishedPages}>
            {activeTab === AdminTab.PublishedPages && <PublishedArtifactsTab />}
          </TabPanel>
          <TabPanel value={AdminTab.PrReport}>{activeTab === AdminTab.PrReport && <PrReportTab />}</TabPanel>
        </Tabs>
        <KnowledgeModal />

        {/* Admin Floating Chat - docked-session floating chat pattern */}
        {/* This page renders no side-panel artifact viewer, so artifact cards offer none. */}
        <ArtifactViewerAvailableProvider available={false}>
          <NotebookFilepondProvider>
            <Box sx={{ position: 'absolute', top: 0, left: 0, width: 0, height: 0, overflow: 'hidden' }}>
              <SessionContainer
                currentSessionId={adminSessionId ?? undefined}
                isLoading={!adminSessionId || adminSession.isPending}
                autoHideOnEmpty={false}
                floatingChatCloseToPill
                floatingChatDockable={false}
                floatingChatHeaderActions={
                  <AdminAssistantNewConversationButton
                    onClick={startNewConversation}
                    disabled={!adminSessionId || isStartingNewConversation}
                  />
                }
                // The conversation is temporary: nothing in it may be shared, published or saved out.
                disableExportActions
              />
            </Box>
          </NotebookFilepondProvider>
        </ArtifactViewerAvailableProvider>
      </Box>
    </UndoToastProvider>
  );
};

export default AdminPage;
