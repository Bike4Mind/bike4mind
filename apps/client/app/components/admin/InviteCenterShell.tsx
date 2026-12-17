import type { ReactNode } from 'react';
import { Stack, Typography } from '@mui/joy';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { hasAdminPermission, isFullAdmin } from '@bike4mind/common';
import { useUser } from '@client/app/contexts/UserContext';
import HeldGrantActions from './InviteCenter/Pending/HeldGrantActions';
import type { AdminSearch } from './adminTabParams';
import {
  DEFAULT_INVITE_CENTER_SECTION,
  INVITE_CENTER_SECTION_IDS,
  INVITE_CENTER_SEARCH_PARSERS,
  INVITE_CENTER_SECTION_PARAM,
  type InviteCenterSectionId,
} from './inviteCenterSearch';
import { AdminPageHeader } from './shared/AdminPageHeader';
import InviteCenter from './InviteCenter';
import GrantPackagesTab from './InviteCenter/Packages/GrantPackagesTab';
import InvitersSection from './InviteCenter/Inviters/InvitersSection';
import PartnerRulesSection from './InviteCenter/Partners/PartnerRulesSection';
import { PendingSection } from './InviteCenter/Pending/PendingSection';
import { RewardsSection } from './InviteCenter/Rewards/RewardsSection';
import { ScheduleSection } from './InviteCenter/Schedule/ScheduleSection';
import { ViewTabs } from './shared/ViewTabs';
import { ADMIN_REGION_GAP } from './shared/adminStyles';

const SECTION_LABELS: Record<InviteCenterSectionId, string> = {
  waitlist: 'Waitlist',
  invites: 'Invites',
  packages: 'Packages',
  inviters: 'Inviters',
  partners: 'Partner signups',
  schedule: 'Schedule',
  pending: 'Pending',
  rewards: 'Rewards',
};

const parseSection = INVITE_CENTER_SEARCH_PARSERS[INVITE_CENTER_SECTION_PARAM];

const VIEWS = INVITE_CENTER_SECTION_IDS.map(id => ({ id, label: SECTION_LABELS[id] }));

const PackagesSection = () => (
  <Stack gap={1}>
    <Typography level="body-sm" sx={{ color: 'text.secondary' }}>
      Add codes and partner domains inside each package.
    </Typography>
    <GrantPackagesTab embedded />
  </Stack>
);

type DelegateSectionId = Extract<InviteCenterSectionId, 'pending' | 'partners'>;

// The Waitlist tab opens to credits:adjust or identity:manage (adminTabPermissions.ts); each opens one section.
const DELEGATE_SECTIONS: ReadonlyArray<{ id: DelegateSectionId; permission: 'credits:adjust' | 'identity:manage' }> = [
  { id: 'pending', permission: 'credits:adjust' },
  { id: 'partners', permission: 'identity:manage' },
];

function DelegateInviteCenter({
  section,
  onSelect,
}: {
  section: InviteCenterSectionId;
  onSelect: (id: string) => unknown;
}) {
  const { currentUser } = useUser();
  const allowed = DELEGATE_SECTIONS.filter(({ permission }) => hasAdminPermission(currentUser, permission));
  if (allowed.length === 0) return null;
  const active = allowed.find(({ id }) => id === section) ?? allowed[0];
  const content =
    active.id === 'pending' ? (
      <div data-testid="invite-center-section-pending">
        <HeldGrantActions />
      </div>
    ) : (
      <div data-testid="invite-center-section-partners">
        <PartnerRulesSection />
      </div>
    );
  if (allowed.length === 1) return content;
  return (
    <Stack gap={ADMIN_REGION_GAP}>
      <ViewTabs
        views={allowed.map(({ id }) => ({ id, label: SECTION_LABELS[id] }))}
        activeId={active.id}
        onSelect={onSelect}
        aria-label="Invite Center sections"
        data-testid="invite-center-sections"
      />
      {content}
    </Stack>
  );
}

export function InviteCenterShell({ waitlist }: { waitlist: ReactNode }) {
  const search = useSearch({ strict: false }) as AdminSearch;
  const navigate = useNavigate();
  const { currentUser } = useUser();
  const section = parseSection(search[INVITE_CENTER_SECTION_PARAM]) ?? DEFAULT_INVITE_CENTER_SECTION;

  // Not the admin tab store: the URL sync would treat it as a tab switch and drop this param.
  const selectSection = (id: string) => {
    const next = parseSection(id);
    return navigate({
      to: '/admin',
      search: (previous: AdminSearch) => ({
        ...previous,
        [INVITE_CENTER_SECTION_PARAM]: next === DEFAULT_INVITE_CENTER_SECTION ? undefined : next,
      }),
      replace: true,
    });
  };

  if (!isFullAdmin(currentUser)) {
    return <DelegateInviteCenter section={section} onSelect={selectSection} />;
  }

  return (
    <Stack gap={ADMIN_REGION_GAP}>
      <AdminPageHeader
        title="Invite Center"
        description="Waitlist, invite codes, packages, partner signups, signup credit schedule, held grants and rewards, in one place."
      />
      <ViewTabs
        views={VIEWS}
        activeId={section}
        onSelect={selectSection}
        aria-label="Invite Center sections"
        data-testid="invite-center-sections"
      />
      <div data-testid={`invite-center-section-${section}`}>
        {section === 'waitlist' ? (
          waitlist
        ) : section === 'invites' ? (
          <InviteCenter />
        ) : section === 'packages' ? (
          <PackagesSection />
        ) : section === 'inviters' ? (
          <InvitersSection />
        ) : section === 'partners' ? (
          <PartnerRulesSection />
        ) : section === 'pending' ? (
          <PendingSection />
        ) : section === 'schedule' ? (
          <ScheduleSection />
        ) : (
          <RewardsSection />
        )}
      </div>
    </Stack>
  );
}
