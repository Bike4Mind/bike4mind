import InviteArrivalCard from '@client/app/components/inbox/InviteArrivalCard';
import React, { ReactNode } from 'react';
import { InboxProvider } from './InboxContext';
import { LLMProvider } from './LLMContext';
import { OrganizationProvider } from './OrganizationContext';
import { SessionsProvider } from './SessionsContext';
import { UserSettingsProvider } from './UserSettingsContext';
import { AdminSettingsProvider } from './AdminSettingsContext';
import { ProjectAddToModalProvider } from '@client/app/components/Project/ProjectAddToModal';
import { SnackbarProvider } from './SnackbarContext';
import CreateTeamModal from '@client/app/components/organizations/CreateTeamModal';
import { ModalTriggerProvider } from './ModalTriggerContext';
import ModalManager from '@client/app/components/modals/ModalManager';
import ModalErrorBoundary from '@client/app/components/modals/ModalErrorBoundary';
import ReferralModal, { ReferralInviteType } from '@client/app/components/referrals/ReferralModal';
import ReferralRewardNotice from '@client/app/components/referrals/ReferralRewardNotice';
import HelpModal from '@client/app/components/HelpModal';
import PromptMetaInspector from '@client/app/components/Session/PromptMetaInspector';
import FileBrowser from '../components/Files/Browser';
import SendToDataLakeModal from '@client/app/components/DataLakeWizard/SendToDataLakeModal';
import MFAEnforcementWrapper from '../components/auth/MFAEnforcementWrapper';
import EmailVerificationBanner from '@client/app/components/EmailVerificationBanner';
import OrgDomainJoinBanner from '@client/app/components/OrgDomainJoinBanner';
import SpaceDomainJoinBanner from '@client/app/components/SpaceDomainJoinBanner';
import CommandPalette from '../components/CommandPalette';
import StudioJobCompletedListener from '@client/app/components/Studio/completion/StudioJobCompletedListener';
import { useDataLakeBatchCompletionSync } from '@client/app/hooks/data/dataLakeWizard';
import { SessionHandoffReceiver } from '@client/app/components/Session/SessionHandoff';

interface ProviderBundleProps {
  children: ReactNode;
}

// Core data providers - grouped to reduce cascading re-renders.
// MFAEnforcementWrapper sits directly under AdminSettingsProvider (it reads enforceMFA there as a
// loading hint; the MFA status decides) and encloses everything else: while a session owes MFA
// enrollment the server 403s every route outside its allowlist (mfaEnrollmentGate in
// server/auth/auth.ts), so the wrapper withholds the app until enrollment is ruled out, except on
// a hint that none is owed (remembered as enrolled, or settings say enforcement is off), whose app
// a refusal withdraws.
const CoreDataProviders: React.FC<{ children: ReactNode }> = ({ children }) => (
  <InboxProvider>
    <UserSettingsProvider>
      <AdminSettingsProvider cacheTTL={5 * 60 * 1000} fetchOnMount={true}>
        <MFAEnforcementWrapper>
          <LLMProvider />
          <InviteArrivalCard />
          {children}
        </MFAEnforcementWrapper>
      </AdminSettingsProvider>
    </UserSettingsProvider>
  </InboxProvider>
);

// Session and organization providers - grouped
export const SessionProviders: React.FC<{ children: ReactNode }> = ({ children }) => (
  <SnackbarProvider>
    <SessionsProvider>
      <OrganizationProvider>{children}</OrganizationProvider>
    </SessionsProvider>
  </SnackbarProvider>
);

// UI and modal providers - grouped
export const UIProviders: React.FC<{ children: ReactNode }> = ({ children }) => (
  <ProjectAddToModalProvider>
    <ModalTriggerProvider>{children}</ModalTriggerProvider>
  </ProjectAddToModalProvider>
);

export const ProviderBundle: React.FC<ProviderBundleProps> = ({ children }) => {
  // Nonvisual - mounted here rather than DataLakeUploadIndicator (Notebook-layout-only) so it
  // subscribes on every route that carries the upload wizard, including standalone premium
  // routes that render ProviderBundle without NotebookLayout. See its own doc comment.
  useDataLakeBatchCompletionSync();

  return (
    <CoreDataProviders>
      <SessionProviders>
        <UIProviders>
          <ModalErrorBoundary>
            <ModalManager />
          </ModalErrorBoundary>
          <ReferralModal inviteType={ReferralInviteType.referral} />
          <ReferralRewardNotice />
          {/* Under AdminSettingsProvider: its feature gate reads admin settings. */}
          <StudioJobCompletedListener />
          <SessionHandoffReceiver />
          <HelpModal />
          <PromptMetaInspector />
          <CreateTeamModal />
          <FileBrowser />
          <SendToDataLakeModal />
          <CommandPalette />
          <EmailVerificationBanner />
          <OrgDomainJoinBanner />
          <SpaceDomainJoinBanner />
          {children}
        </UIProviders>
      </SessionProviders>
    </CoreDataProviders>
  );
};
