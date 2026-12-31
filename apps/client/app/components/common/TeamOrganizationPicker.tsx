import type { FC } from 'react';
import { Box, FormControl, FormLabel, Option, Select } from '@mui/joy';
import type { UserOrganization } from '@client/app/hooks/useWorkingOrganization';

type TeamOrganizationPickerProps = {
  organizations: UserOrganization[];
  value: string | null;
  onChange: (organizationId: string) => void;
  loading: boolean;
  disabled: boolean;
};

/** Which organization a Team page is published to. It never changes the selected account or who pays. */
export const TeamOrganizationPicker: FC<TeamOrganizationPickerProps> = ({
  organizations,
  value,
  onChange,
  loading,
  disabled,
}) => (
  // The visibility row this sits in selects itself on click, and the open list's clicks bubble here too.
  <Box onClick={event => event.stopPropagation()} sx={{ mt: 1, minWidth: 0, cursor: 'default' }}>
    <FormControl size="sm" disabled={disabled || loading}>
      <FormLabel>Organization</FormLabel>
      <Select
        size="sm"
        value={value}
        onChange={(_event, next) => {
          if (next) onChange(next);
        }}
        placeholder={loading ? 'Loading organizations...' : 'Choose an organization'}
        data-testid="publish-share-team-org"
        sx={{ width: '100%', minWidth: 0 }}
      >
        {organizations.map(organization => (
          <Option key={organization.id} value={organization.id}>
            {organization.name}
          </Option>
        ))}
      </Select>
    </FormControl>
  </Box>
);
