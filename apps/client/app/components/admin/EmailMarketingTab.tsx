import { Stack } from '@mui/joy';
import { useEffect, useState } from 'react';
import { useNavigate, useSearch } from '@tanstack/react-router';
import ContextHelpButton from '@client/app/components/help/ContextHelpButton';
import { AdminPageHeader, ViewTabs, type ViewTab } from './shared';
import { ADMIN_REGION_GAP } from './shared/adminStyles';
import EmailTemplatesPanel from './email/EmailTemplatesPanel';
import EmailJobsPanel from './email/EmailJobsPanel';
import AudienceCensusCard from './email/AudienceCensusCard';
import type { EmailMarketingSearch } from './email/emailMarketingSearch';
import type { AdminSearch } from './adminTabParams';

const VIEWS: readonly ViewTab[] = [
  { id: 'templates', label: 'Templates' },
  { id: 'campaigns', label: 'Campaigns' },
  { id: 'audience', label: 'Audience' },
];

export default function EmailMarketingTab() {
  const search = useSearch({ strict: false }) as EmailMarketingSearch;
  // Read once: the link opens a campaign, then leaves the URL so Back and a reload act normally.
  const [link] = useState(() => ({
    view: search.emailCampaign ? 'campaigns' : (search.emailView ?? 'templates'),
    campaign: search.emailCampaign,
    section: search.campaignSection,
  }));
  const [activeView, setActiveView] = useState<string>(link.view);
  const navigate = useNavigate();
  useEffect(() => {
    if (!link.campaign) return;
    void navigate({
      to: '/admin',
      search: (previous: AdminSearch) => ({
        ...previous,
        emailView: undefined,
        emailCampaign: undefined,
        campaignSection: undefined,
      }),
      replace: true,
    });
  }, [link.campaign, navigate]);

  return (
    <Stack sx={{ gap: ADMIN_REGION_GAP, minWidth: 0 }} data-testid="admin-email-marketing-tab">
      <AdminPageHeader
        title="Email marketing"
        description="Reusable email templates and the campaigns that send them to users and the waitlist."
        actions={<ContextHelpButton helpId="admin/email-marketing" tooltipText="Email marketing help" />}
      />
      <ViewTabs
        views={VIEWS}
        activeId={activeView}
        onSelect={setActiveView}
        aria-label="Email marketing views"
        data-testid="email-marketing-views"
      />
      {activeView === 'templates' && <EmailTemplatesPanel />}
      {activeView === 'campaigns' && <EmailJobsPanel initialJobId={link.campaign} initialSection={link.section} />}
      {activeView === 'audience' && <AudienceCensusCard />}
    </Stack>
  );
}
