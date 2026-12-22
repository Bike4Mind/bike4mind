import type { FC } from 'react';
import { Autocomplete, Card, FormControl, FormHelperText, FormLabel, Stack, Typography } from '@mui/joy';
import type { IOrganizationDocument, IUserDocument, WithId } from '@bike4mind/common';

/**
 * Who may publish as the org besides its owner (stored as `publisherUserIds`; billing owner and
 * platform admin only). Controlled: OrganizationGroups owns the staged selection and the one save bar,
 * and renders this only while official publishing is on. Modelled on OrgAdminsEditor in
 * OrganizationGroups.tsx; read its comments for why chips resolve against the full roster.
 */
const OrgPublishersEditor: FC<{
  organization: WithId<IOrganizationDocument>;
  /** The whole org roster - resolves the CURRENT publishers to chips, eligible or not. */
  members: IUserDocument[];
  /** The subset that may be newly added. */
  assignableMembers: IUserDocument[];
  /** The owner sees "you"; a platform admin sees the owner named. */
  viewerIsOwner: boolean;
  selected: string[];
  onSelectedChange: (ids: string[]) => void;
}> = ({ organization, members, assignableMembers, viewerIsOwner, selected, onSelectedChange }) => {
  // Eligibility narrows the OPTIONS only; chips resolve against the full roster, so a sitting publisher
  // who is no longer eligible stays visible and is removed only by an explicit act. The owner holds
  // publishing implicitly and is never offered.
  const selectedMembers = members.filter(member => selected.includes(member.id));
  const options = [
    ...assignableMembers.filter(member => member.id !== organization.userId),
    ...selectedMembers.filter(
      member => member.id !== organization.userId && !assignableMembers.some(assignable => assignable.id === member.id)
    ),
  ];
  const name = organization.name;
  const keepsPosts = 'Removing someone keeps the posts they already published.';
  const helper =
    selected.length === 0
      ? `Only the team owner can publish as ${name}.`
      : viewerIsOwner
        ? `You can always publish as ${name} because you own this team. ${keepsPosts}`
        : `The team owner can always publish as ${name}. ${keepsPosts}`;

  return (
    <Card variant="outlined" sx={{ p: 2 }} data-testid="org-publishers-card">
      <Stack spacing={1.5}>
        <Typography level="title-md">Official publishers</Typography>
        <Typography level="body-sm">
          These people can publish posts as {name}. Everyone else publishes as themselves.
        </Typography>
        <FormControl>
          <FormLabel>Publishers</FormLabel>
          <Autocomplete
            multiple
            options={options}
            value={selectedMembers}
            getOptionLabel={member => member.name || member.email || member.id}
            isOptionEqualToValue={(option, value) => option.id === value.id}
            onChange={(_event, value) => onSelectedChange(value.map(member => member.id))}
            placeholder={selectedMembers.length ? '' : 'Add a member'}
            data-testid="org-publishers-input"
          />
          <FormHelperText data-testid="org-publishers-helper">{helper}</FormHelperText>
        </FormControl>
      </Stack>
    </Card>
  );
};

export default OrgPublishersEditor;
