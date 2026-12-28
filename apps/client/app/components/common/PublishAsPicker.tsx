import type { FC, ReactNode } from 'react';
import { Avatar, Box, FormControl, FormLabel, Radio, RadioGroup, Sheet, Typography } from '@mui/joy';
import PublicIcon from '@mui/icons-material/Public';
import VerifiedOutlinedIcon from '@mui/icons-material/VerifiedOutlined';
import OrganizationAvatar from '@client/app/components/organizations/OrganizationAvatar';
import { useUser } from '@client/app/contexts/UserContext';
import type { OfficialPublisherOrg } from '@client/app/hooks/useOfficialPublisherOrg';
import { useGetAppFileUrl } from '@client/app/utils/s3';

export type PublishAsChoice = 'user' | 'organization';

type OptionCardProps = {
  value: PublishAsChoice;
  selected: boolean;
  disabled: boolean;
  avatar: ReactNode;
  name: ReactNode;
  detail: string;
  accessibleName: string;
};

const OptionCard: FC<OptionCardProps> = ({ value, selected, disabled, avatar, name, detail, accessibleName }) => (
  <Sheet
    variant="outlined"
    data-testid={`publish-share-as-${value}-card`}
    sx={{
      display: 'flex',
      alignItems: 'center',
      gap: 1.25,
      p: 1.5,
      minWidth: 0,
      borderRadius: 'sm',
      borderColor: selected ? 'primary.500' : 'divider',
      bgcolor: selected ? 'primary.softBg' : 'transparent',
    }}
  >
    {avatar}
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Typography level="title-sm" noWrap>
        {name}
      </Typography>
      <Typography level="body-xs" textColor="text.tertiary" noWrap>
        {detail}
      </Typography>
    </Box>
    <Radio
      overlay
      value={value}
      disabled={disabled}
      slotProps={{ input: { 'aria-label': accessibleName, 'data-testid': `publish-share-as-${value}` } }}
    />
  </Sheet>
);

type PublishAsPickerProps = {
  organization: OfficialPublisherOrg;
  value: PublishAsChoice;
  onChange: (next: PublishAsChoice) => void;
  disabled: boolean;
};

/** Who a new page is published under. Rendered only for someone who may publish as the organization. */
export const PublishAsPicker: FC<PublishAsPickerProps> = ({ organization, value, onChange, disabled }) => {
  const currentUser = useUser(s => s.currentUser);
  const getAppFileUrl = useGetAppFileUrl();
  const userName = currentUser?.name ?? '';

  return (
    <FormControl sx={{ mb: 2 }}>
      <FormLabel>Publish as</FormLabel>
      <RadioGroup
        value={value}
        onChange={event => onChange(event.target.value as PublishAsChoice)}
        data-testid="publish-share-as"
        sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.25 }}
      >
        <OptionCard
          value="user"
          selected={value === 'user'}
          disabled={disabled}
          avatar={
            <Avatar size="sm" src={currentUser?.photoUrl ? getAppFileUrl({ key: currentUser.photoUrl }) : undefined}>
              {userName.charAt(0).toUpperCase()}
            </Avatar>
          }
          name="You"
          detail={userName}
          accessibleName={`You, ${userName}`}
        />
        <OptionCard
          value="organization"
          selected={value === 'organization'}
          disabled={disabled}
          avatar={<OrganizationAvatar organization={organization} size="sm" sx={{ borderRadius: 'sm' }} />}
          name={
            <>
              {organization.name} <VerifiedOutlinedIcon sx={{ fontSize: 'md', verticalAlign: 'text-bottom' }} />
            </>
          }
          detail="Official post"
          accessibleName={`${organization.name}, official post`}
        />
      </RadioGroup>
      {value === 'organization' && (
        <Box
          sx={{ display: 'flex', gap: 1.25, mt: 1.5, p: 1.5, borderRadius: 'md', bgcolor: 'background.level1' }}
          data-testid="publish-share-as-note"
        >
          <PublicIcon fontSize="small" />
          <Typography level="body-sm">
            <strong>{`Public, under ${organization.name}'s name.`}</strong>{' '}
            {organization.slug
              ? `Anyone can read it, and it appears on the ${organization.name} feed. `
              : 'Anyone can read it. '}
            You are credited as the author.
          </Typography>
        </Box>
      )}
    </FormControl>
  );
};
