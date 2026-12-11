import { Chip, FormControl, FormHelperText, FormLabel, Option, Select, Stack, Typography } from '@mui/joy';
import { useQuery } from '@tanstack/react-query';
import { isGrantPackageExpired } from '@bike4mind/common';
import {
  fetchGrantPackages,
  GRANT_PACKAGES_QUERY_KEY,
  type GrantPackageRow,
} from '@client/app/utils/grantPackageAPICalls';
import { GrantPackageGrants, grantPackageGrantsText } from './GrantPackageGrants';

const capText = (cap: number | null) => (cap === null ? 'uncapped' : `cap ${cap.toLocaleString()}`);

export const grantPackageUsage = (pkg: GrantPackageRow) => {
  const redeemed = `${pkg.redeemedTotal.toLocaleString()}${pkg.totalCap === null ? '' : ` / ${pkg.totalCap.toLocaleString()}`} redeemed`;
  const hits = pkg.capHits
    ? `cap hit ${pkg.capHits.toLocaleString()} times${pkg.lastCapHitAt ? `, last ${new Date(pkg.lastCapHitAt).toUTCString()}` : ''}`
    : 'cap never hit';
  const state = !pkg.active ? ' (inactive)' : isGrantPackageExpired(pkg) ? ' (expired)' : '';
  return `${redeemed}; ${hits}${state}`;
};

export const useGrantPackageOptions = () =>
  useQuery({
    queryKey: [GRANT_PACKAGES_QUERY_KEY, { all: true }],
    // Every page, so a package older than the newest 100 can still be picked or shown as selected.
    queryFn: async () => {
      const first = await fetchGrantPackages({ page: 1, limit: 100 });
      const pages = Array.from({ length: Math.max(0, first.meta.totalPages - 1) }, (_, i) => i + 2);
      const rest = await Promise.all(pages.map(page => fetchGrantPackages({ page, limit: 100 })));
      return { ...first, data: [...first.data, ...rest.flatMap(r => r.data)] };
    },
  });

/** The picked package's row, so a form can show the credits and storage it will grant. */
export const useSelectedGrantPackage = (id: string | null) => {
  const { data } = useGrantPackageOptions();
  return id ? data?.data.find(pkg => pkg.id === id) : undefined;
};

type Props = {
  value: string | null;
  onChange: (id: string | null) => void;
  testId: string;
  helperText?: string;
  disabled?: boolean;
  /** A package must be chosen: no None option, and the field is marked required. */
  required?: boolean;
  /** Narrows which active packages are offered; a package already selected is always kept visible. */
  filter?: (pkg: GrantPackageRow) => boolean;
};

/**
 * Grant package picker, optional unless `required`. Inactive or expired packages are listed only when already selected, so an
 * existing link stays visible but cannot be newly chosen.
 */
const GrantPackageSelect = ({ value, onChange, testId, helperText, disabled, required, filter }: Props) => {
  const { data, isPending, isError } = useGrantPackageOptions();
  const packages = (data?.data ?? []).filter(
    pkg => (pkg.active && !isGrantPackageExpired(pkg) && (!filter || filter(pkg))) || pkg.id === value
  );
  const selected = packages.find(pkg => pkg.id === value);

  return (
    <FormControl required={required}>
      <FormLabel>Grant package</FormLabel>
      <Select
        value={value ?? ''}
        onChange={(_, next) => onChange(next ? String(next) : null)}
        disabled={disabled || isPending}
        required={required}
        placeholder={isPending ? 'Loading packages...' : required ? 'Choose a package' : undefined}
        slotProps={{ button: { 'data-testid': testId } }}
      >
        {!required && <Option value="">None</Option>}
        {packages.map(pkg => {
          const summary = (
            <span>
              {pkg.name}
              {pkg.legacy && (
                <Chip size="sm" variant="soft" sx={{ ml: 1 }} data-testid={`${testId}-legacy-${pkg.id}`}>
                  Legacy
                </Chip>
              )}{' '}
              ({pkg.credits.toLocaleString()} credits, {capText(pkg.totalCap)}, daily {capText(pkg.dailyCap)})
            </span>
          );
          return (
            <Option key={pkg.id} value={pkg.id} label={summary} data-testid={`${testId}-option-${pkg.id}`}>
              <Stack>
                {summary}
                <Typography level="body-xs" sx={{ color: 'text.tertiary' }} data-testid={`${testId}-grants-${pkg.id}`}>
                  Grants {grantPackageGrantsText(pkg)}
                </Typography>
              </Stack>
            </Option>
          );
        })}
      </Select>
      <FormHelperText data-testid={`${testId}-usage`}>
        {isError ? 'Could not load packages' : selected ? grantPackageUsage(selected) : helperText}
      </FormHelperText>
      {selected && <GrantPackageGrants pkg={selected} testId={`${testId}-selected-grants`} />}
    </FormControl>
  );
};

export default GrantPackageSelect;
