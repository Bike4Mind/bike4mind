import React, { useCallback, useEffect } from 'react';
import { Avatar, Stack, Typography } from '@mui/joy';
import { isAxiosError } from 'axios';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { toast } from 'sonner';
import {
  AdminDialog,
  DataTable,
  EmptyState,
  ErrorState,
  Fact,
  LoadingState,
  SectionCard,
  StatusChip,
} from '@client/app/components/admin/shared';
import { useOrgSpace, useOrgSpaces, type OrgSpacePerson } from '@client/app/hooks/data/orgSpaces';

const ROLE_LABEL: Record<OrgSpacePerson['role'], string> = { owner: 'Owner', admin: 'Admin', member: 'Member' };
const JOINED_VIA_LABEL: Record<NonNullable<OrgSpacePerson['joinedVia']>, string> = {
  invite: 'Invite',
  link: 'Link',
  domain: 'Domain',
};

const SPACE_ID_PATTERN = /^[a-f0-9]{24}$/i;

const personLabel = (person: OrgSpacePerson) => person.email ?? person.username ?? person.userId;

const PersonCell: React.FC<{ person: OrgSpacePerson }> = ({ person }) => (
  <Stack direction="row" alignItems="center" gap={1}>
    <Avatar size="sm" src={person.avatar ?? undefined} alt={person.username ?? ''} />
    <Typography level="body-sm">{personLabel(person)}</Typography>
    {person.inOrg && <StatusChip tone="info" label="In org" data-testid={`org-space-in-org-${person.userId}`} />}
  </Stack>
);

const OrgSpaceDetail: React.FC<{
  organizationId: string;
  spaceId: string | null;
  onClose: () => void;
}> = ({ organizationId, spaceId, onClose }) => {
  // A malformed id is answered here without a request, so the toast never depends on the server's 400 path.
  const isMalformed = !!spaceId && !SPACE_ID_PATTERN.test(spaceId);
  const query = useOrgSpace(organizationId, isMalformed ? null : spaceId);
  const status = isAxiosError(query.error) ? query.error.response?.status : undefined;
  const isUnknown = isMalformed || status === 400 || status === 404;

  useEffect(() => {
    if (!spaceId || !isUnknown) return;
    toast.error('That Space could not be found.', { id: 'org-space-not-found' });
    onClose();
  }, [spaceId, isUnknown, onClose]);

  const detail = query.data;
  const space = detail?.space;

  return (
    <AdminDialog open={!!spaceId} onClose={onClose} title="Space" width={960} data-testid="org-space-detail">
      {space && detail ? (
        <Stack gap={2}>
          <Typography level="title-lg" data-testid="org-space-name">
            {space.name}
          </Typography>

          <SectionCard title="Details">
            <Fact label="Description">{space.description}</Fact>
            <Fact label="Owner">{personLabel(space.owner)}</Fact>
            <Fact label="Created">{new Date(space.createdAt).toLocaleString()}</Fact>
          </SectionCard>

          <SectionCard title="Members" body="custom">
            <DataTable
              label="Space members"
              rows={[space.owner, ...space.members]}
              getRowId={person => person.userId}
              rowTestId={person => `org-space-member-${person.userId}`}
              columns={[
                { id: 'person', label: 'Member', render: person => <PersonCell person={person} /> },
                { id: 'role', label: 'Role', render: person => ROLE_LABEL[person.role] },
                {
                  id: 'joinedVia',
                  label: 'Joined by',
                  render: person => (person.joinedVia ? JOINED_VIA_LABEL[person.joinedVia] : '-'),
                },
                {
                  id: 'joinedAt',
                  label: 'Joined',
                  render: person => (person.joinedAt ? new Date(person.joinedAt).toLocaleDateString() : '-'),
                },
              ]}
              pagination={false}
              onRetry={() => void query.refetch()}
              minWidth="36rem"
            />
          </SectionCard>

          <SectionCard title="Domains" body="custom" data-testid="org-space-domains">
            {detail.domains.length === 0 ? (
              <Typography level="body-sm" sx={{ p: 2 }}>
                This Space holds no domains.
              </Typography>
            ) : (
              <Stack gap={1} sx={{ p: 2 }}>
                {detail.domains.map(claim => (
                  <Stack key={claim.id} direction="row" alignItems="center" gap={1}>
                    <Typography level="body-sm">{claim.domain}</Typography>
                    <StatusChip tone={claim.status === 'verified' ? 'good' : 'warn'} label={claim.status} />
                  </Stack>
                ))}
              </Stack>
            )}
          </SectionCard>
        </Stack>
      ) : query.isError && !isUnknown ? (
        <ErrorState message="This Space could not be loaded." onRetry={() => void query.refetch()} />
      ) : (
        <LoadingState label="Loading Space" />
      )}
    </AdminDialog>
  );
};

const OrgSpacesTab: React.FC<{ organizationId: string }> = ({ organizationId }) => {
  const { data, isLoading, isError, refetch } = useOrgSpaces(organizationId);
  const navigate = useNavigate();
  const openSpace = useSearch({
    strict: false,
    select: search => (search as Record<string, unknown>).space,
  });
  const openSpaceId = typeof openSpace === 'string' ? openSpace : null;

  const setOpenSpaceId = useCallback(
    (id: string | null) =>
      void navigate({
        to: '/organizations/$id',
        params: { id: organizationId },
        search: (previous: Record<string, unknown>) => ({ ...previous, space: id ?? undefined }),
        replace: true,
      }),
    [navigate, organizationId]
  );
  const closeDetail = useCallback(() => setOpenSpaceId(null), [setOpenSpaceId]);

  const rows = data?.spaces ?? [];

  return (
    <Stack gap={2} data-testid="org-spaces-tab">
      <DataTable
        label="Spaces"
        testId="org-spaces-table"
        rows={isError ? [] : rows}
        getRowId={space => space.id}
        rowTestId={space => `org-spaces-row-${space.id}`}
        loading={isLoading}
        error={isError ? 'Spaces could not be loaded.' : undefined}
        onRetry={() => void refetch()}
        empty={
          <EmptyState title="No Spaces yet" description="Spaces that belong to this team appear here." action={null} />
        }
        columns={[
          {
            id: 'name',
            label: 'Name',
            sortValue: space => space.name.toLowerCase(),
            render: space => <Typography level="body-sm">{space.name}</Typography>,
          },
          { id: 'owner', label: 'Owner', render: space => <PersonCell person={space.owner} /> },
          {
            id: 'members',
            label: 'Members',
            render: space => `${space.memberCount} (${space.orgMemberCount} in this org)`,
          },
          { id: 'domains', label: 'Domains', numeric: true, render: space => space.domainCount },
          {
            id: 'createdAt',
            label: 'Created',
            sortValue: space => space.createdAt,
            render: space => new Date(space.createdAt).toLocaleDateString(),
          },
        ]}
        onRowActivate={space => setOpenSpaceId(space.id)}
        minWidth="44rem"
      />
      {data?.truncated && (
        <Typography level="body-sm" data-testid="org-spaces-truncated">
          Showing the first {rows.length} Spaces by name.
        </Typography>
      )}
      <OrgSpaceDetail organizationId={organizationId} spaceId={openSpaceId} onClose={closeDetail} />
    </Stack>
  );
};

export default OrgSpacesTab;
