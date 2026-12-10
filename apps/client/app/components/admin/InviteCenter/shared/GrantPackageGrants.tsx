import { Chip, Stack, Typography } from '@mui/joy';
import type { IGrantPackage } from '@bike4mind/common';

type Grants = Pick<IGrantPackage, 'tags' | 'entitlements'>;

/** One line naming what a package grants, for places with room for text only (a picker option). */
export const grantPackageGrantsText = ({ tags, entitlements }: Grants): string => {
  const parts = [
    ...(entitlements?.length ? [`entitlements: ${entitlements.join(', ')}`] : []),
    ...(tags?.length ? [`tags: ${tags.join(', ')}`] : []),
  ];
  return parts.length ? parts.join('; ') : 'no entitlements or tags';
};

/** A package's entitlement keys, then its tags, as chips styled apart so access is not read as a label. */
export const GrantPackageGrants = ({ pkg, testId }: { pkg: Grants; testId: string }) => {
  const entitlements = pkg.entitlements ?? [];
  const tags = pkg.tags ?? [];
  if (entitlements.length === 0 && tags.length === 0) {
    return (
      <Typography level="body-xs" sx={{ color: 'text.tertiary' }} data-testid={`${testId}-none`}>
        -
      </Typography>
    );
  }
  return (
    <Stack direction="row" gap={0.5} flexWrap="wrap" data-testid={testId}>
      {entitlements.map(key => (
        <Chip key={`e-${key}`} size="sm" variant="soft" color="primary" data-testid={`${testId}-entitlement-${key}`}>
          {key}
        </Chip>
      ))}
      {tags.map(tag => (
        <Chip key={`t-${tag}`} size="sm" variant="outlined" color="neutral" data-testid={`${testId}-tag-${tag}`}>
          {tag}
        </Chip>
      ))}
    </Stack>
  );
};
