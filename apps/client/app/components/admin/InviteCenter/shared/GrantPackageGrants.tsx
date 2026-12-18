import { Chip, Stack, Typography } from '@mui/joy';
import type { IGrantPackage } from '@bike4mind/common';

type Grants = Pick<IGrantPackage, 'tags' | 'entitlements' | 'storageMb' | 'landingPath'>;

/** One line naming what a package grants, for places with room for text only (a picker option). */
export const grantPackageGrantsText = ({ tags, entitlements, storageMb, landingPath }: Grants): string => {
  const parts = [
    ...(entitlements?.length ? [`entitlements: ${entitlements.join(', ')}`] : []),
    ...(tags?.length ? [`tags: ${tags.join(', ')}`] : []),
    ...(storageMb ? [`storage: ${storageMb.toLocaleString()} MB`] : []),
    ...(landingPath ? [`landing: ${landingPath}`] : []),
  ];
  return parts.length ? parts.join('; ') : 'no grants';
};

/** A package's entitlement keys, tags, storage and landing, as chips styled apart so access is not read as a label. */
export const GrantPackageGrants = ({ pkg, testId }: { pkg: Grants; testId: string }) => {
  const entitlements = pkg.entitlements ?? [];
  const tags = pkg.tags ?? [];
  const { storageMb, landingPath } = pkg;
  if (entitlements.length === 0 && tags.length === 0 && !storageMb && !landingPath) {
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
      {storageMb ? (
        <Chip size="sm" variant="soft" color="neutral" data-testid={`${testId}-storage`}>
          {storageMb.toLocaleString()} MB storage
        </Chip>
      ) : null}
      {landingPath ? (
        <Chip size="sm" variant="soft" color="neutral" data-testid={`${testId}-landing`}>
          lands on {landingPath}
        </Chip>
      ) : null}
    </Stack>
  );
};
