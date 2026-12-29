import { FC, useState } from 'react';
import { Button, FormControl, FormHelperText, Input, Stack, Typography } from '@mui/joy';
import { OrgSlugSchema, type IOrganizationDocument, type WithId } from '@bike4mind/common';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  getOfficialPostCount,
  setOrganizationOfficialPublishing,
  type OfficialPublishingState,
} from '@client/app/utils/organizationAPICalls';
import { officialFeedPath } from '@client/app/utils/officialFeedPath';
import { getErrorMessage } from '@client/app/utils/error';
import { ActionDialog, ADMIN_REASON_PRESETS, SectionCard, StatusChip } from './shared';
import { AdminPermissionAction } from './shared/MissingPermission';

type Pending = 'on' | 'off' | null;

const toDate = (value: string | Date | null | undefined): Date | null => (value ? new Date(value) : null);

/**
 * Platform-admin card to turn official publishing on for a team, with its feed address. Both turning
 * on and off go through a reason dialog. The address is fixed while on; the saved state is held locally
 * because the admin org profile passes a snapshot that does not refresh after a save (see
 * OrganizationSegmentCard).
 */
const OrganizationOfficialPublishingCard: FC<{ org: WithId<IOrganizationDocument> }> = ({ org }) => {
  const queryClient = useQueryClient();
  const orgKey = `${org.id}|${org.slug ?? ''}|${org.officialPublishing?.enabled ?? ''}`;
  const [syncedOrgKey, setSyncedOrgKey] = useState(orgKey);
  const [saved, setSaved] = useState<OfficialPublishingState>({
    slug: org.slug,
    officialPublishing: org.officialPublishing,
  });
  const [slugDraft, setSlugDraft] = useState(org.slug ?? '');
  const [pending, setPending] = useState<Pending>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  if (orgKey !== syncedOrgKey) {
    setSyncedOrgKey(orgKey);
    setSaved({ slug: org.slug, officialPublishing: org.officialPublishing });
    setSlugDraft(org.slug ?? '');
  }

  const enabled = saved.officialPublishing?.enabled === true;
  const verifiedAt = toDate(saved.officialPublishing?.verifiedAt);
  const slugCheck = OrgSlugSchema.safeParse(slugDraft);
  const slugInvalid = slugDraft.trim() !== '' && !slugCheck.success;

  const mutation = useMutation({
    mutationFn: ({
      change,
      reason,
    }: {
      change: { enabled: true; slug: string } | { enabled: false };
      reason: string;
    }) => setOrganizationOfficialPublishing(org.id, change, reason),
    onSuccess: (result, { change }) => {
      setSaved(result);
      setSlugDraft(result.slug ?? '');
      setServerError(null);
      setPending(null);
      queryClient.invalidateQueries({ queryKey: ['organizations'] });
      toast.success(change.enabled ? 'Official publishing turned on' : 'Official publishing turned off');
    },
    onError: error => {
      setServerError(getErrorMessage(error));
      setPending(null);
    },
  });

  // Read each time the dialog opens: the number is what the admin is about to take offline. The query
  // keeps its last result while the dialog is closed, so only a finished, successful read is shown.
  const {
    data: postCount,
    isSuccess: postCountRead,
    isFetching: postCountRefreshing,
  } = useQuery({
    queryKey: ['official-post-count', org.id],
    queryFn: () => getOfficialPostCount(org.id),
    enabled: pending === 'off',
    staleTime: 0,
    gcTime: 0,
  });

  const subtitle = enabled
    ? `Verified ${verifiedAt ? verifiedAt.toLocaleDateString() : ''}.`
    : "Lets named members publish public posts under this organization's name, with a verified check.";

  return (
    <SectionCard
      title="Official publishing"
      body="custom"
      action={
        <StatusChip
          tone={enabled ? 'good' : 'neutral'}
          label={enabled ? 'On' : 'Off'}
          data-testid="org-official-publishing-status"
        />
      }
      data-testid="org-official-publishing-card"
    >
      <Stack spacing={1.5} sx={{ p: 2 }}>
        <Typography level="body-sm" data-testid="org-official-publishing-subtitle">
          {subtitle}
        </Typography>
        <FormControl error={slugInvalid || serverError !== null}>
          <Typography level="title-sm" component="label" htmlFor="org-official-publishing-slug">
            Feed address
          </Typography>
          <AdminPermissionAction requirement="orgs:manage">
            {disabled => (
              <Input
                size="sm"
                startDecorator="/o/"
                disabled={disabled || enabled}
                value={slugDraft}
                onChange={event => {
                  setSlugDraft(event.target.value);
                  setServerError(null);
                }}
                slotProps={{
                  input: { id: 'org-official-publishing-slug', 'data-testid': 'org-official-publishing-slug-input' },
                }}
              />
            )}
          </AdminPermissionAction>
          <FormHelperText data-testid="org-official-publishing-slug-helper">
            {serverError ??
              (enabled
                ? 'Turn off official publishing to change the address.'
                : '3 to 40 lowercase letters, numbers or hyphens.')}
          </FormHelperText>
        </FormControl>
        <Stack direction="row" spacing={1}>
          <AdminPermissionAction requirement="orgs:manage">
            {disabled =>
              enabled ? (
                <Button
                  size="sm"
                  variant="outlined"
                  color="danger"
                  disabled={disabled}
                  onClick={() => setPending('off')}
                  data-testid="org-official-publishing-turn-off-btn"
                >
                  Turn off...
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={disabled || !slugCheck.success}
                  onClick={() => setPending('on')}
                  data-testid="org-official-publishing-turn-on-btn"
                >
                  Turn on...
                </Button>
              )
            }
          </AdminPermissionAction>
          {enabled && saved.slug && (
            <Button
              component="a"
              href={officialFeedPath(saved.slug)}
              target="_blank"
              rel="noopener"
              size="sm"
              variant="outlined"
              color="neutral"
              data-testid="org-official-publishing-view-feed"
            >
              View feed
            </Button>
          )}
        </Stack>
      </Stack>
      <ActionDialog
        open={pending === 'on'}
        onClose={() => setPending(null)}
        title={`Turn on official publishing for ${org.name}?`}
        description={`${org.name} gets a verified check and a public feed at /o/${slugCheck.success ? slugCheck.data : ''}. Only the owner and the publishers they choose can post.`}
        reasonPresets={ADMIN_REASON_PRESETS.orgOfficialPublishing}
        confirmLabel="Turn on"
        pending={mutation.isPending}
        onConfirm={async reason => {
          if (!slugCheck.success) return;
          await mutation
            .mutateAsync({ change: { enabled: true, slug: slugCheck.data }, reason })
            .catch(() => undefined);
        }}
        data-testid="org-official-publishing-on-dialog"
      />
      <ActionDialog
        open={pending === 'off'}
        onClose={() => setPending(null)}
        title={`Turn off official publishing for ${org.name}?`}
        description={
          <>
            {postCountRead && !postCountRefreshing ? (
              <strong>{`${postCount} official ${postCount === 1 ? 'post' : 'posts'}`}</strong>
            ) : (
              'Official posts'
            )}{' '}
            and the feed stop loading for everyone. Nothing is deleted. Turning it back on restores them.
          </>
        }
        reasonPresets={ADMIN_REASON_PRESETS.orgOfficialPublishing}
        confirmLabel="Turn off"
        tone="danger"
        pending={mutation.isPending}
        onConfirm={async reason => {
          await mutation.mutateAsync({ change: { enabled: false }, reason }).catch(() => undefined);
        }}
        data-testid="org-official-publishing-off-dialog"
      />
    </SectionCard>
  );
};

export default OrganizationOfficialPublishingCard;
