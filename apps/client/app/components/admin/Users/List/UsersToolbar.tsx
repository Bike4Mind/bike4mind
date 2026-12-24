import { useMemo, useState } from 'react';
import { Button, Dropdown, Menu, MenuButton, MenuItem, Stack, Typography } from '@mui/joy';
import AddIcon from '@mui/icons-material/Add';
import { useQuery } from '@tanstack/react-query';
import {
  CREDITS_PAGE_READ,
  PREDEFINED_USER_TAGS,
  hasAdminPermission,
  meetsAdminPermissionRequirement,
} from '@bike4mind/common';
import { useGetUserTags } from '@client/app/hooks/data/user';
import { useGetAllOrganizations } from '@client/app/utils/organizationAPICalls';
import { OAUTH_CLIENTS_QUERY_KEY, fetchOAuthClients } from '@client/app/utils/oauthClientAPICalls';
import { useUser } from '@client/app/contexts/UserContext';
import {
  USER_FUNNEL_STEP_FILTERS,
  USER_PLAN_FILTERS,
  USER_RISK_FILTERS,
  USER_SIGNED_UP_FILTERS,
  USER_SIGNUP_METHOD_FILTERS,
  USER_STATUS_FILTERS,
  USER_VERDICT_FILTERS,
  type UserFunnelStep,
} from '@bike4mind/server-utils/app/utils/adminUsersFilter';
import { countryName } from '../../Analytics/ByCountry/countryFormat';
import { AdminSearchInput } from '../../shared/FilterBar';
import { FilterChip, type FilterChipOption } from '../../shared/FilterChip';
import { SegmentedControl } from '../../shared/SegmentedControl';
import { adminFocus, adminFocusScope } from '../../shared/adminStyles';
import {
  CLEARED_FILTER_PARAMS,
  countActiveFilters,
  USERS_SEARCH_PARSERS,
  type UsersFilterKey,
  type UsersListParams,
} from '../usersTabSearch';
import { PLAN_LABELS, SIGNUP_METHOD_LABELS } from './usersColumns';
import { useAdminRoleList } from '../useAdminRoleList';

const CLEARED_ACQUISITION = {
  acqTouch: undefined,
  acqSource: undefined,
  acqMedium: undefined,
  acqCampaign: undefined,
  acqUnattributed: undefined,
  acqConverted: undefined,
  acqWindow: undefined,
} satisfies Partial<UsersListParams>;

// The Analytics acquisition row the list is narrowed to.
function acquisitionLabel(params: UsersListParams): string {
  const touch = params.acqTouch === 'last' ? 'last touch' : 'first touch';
  const row = params.acqUnattributed
    ? 'Unattributed'
    : [params.acqSource, params.acqMedium, params.acqCampaign].filter(Boolean).join(' / ');
  return `${row} (${touch}${params.acqConverted ? `, paid within ${params.acqWindow ?? '30'}d` : ''})`;
}

const capitalize = (value: string) => value[0].toUpperCase() + value.slice(1);

type SingleFilter = { key: Exclude<UsersFilterKey, 'emailDomain'>; label: string; options: FilterChipOption[] };

const SINGLE_FILTERS: SingleFilter[] = [
  { key: 'status', label: 'Status', options: USER_STATUS_FILTERS.map(value => ({ value, label: capitalize(value) })) },
  { key: 'plan', label: 'Plan', options: USER_PLAN_FILTERS.map(value => ({ value, label: PLAN_LABELS[value] })) },
  { key: 'risk', label: 'Risk', options: USER_RISK_FILTERS.map(value => ({ value, label: capitalize(value) })) },
  {
    key: 'signedUp',
    label: 'Signed up',
    options: USER_SIGNED_UP_FILTERS.map(value => ({ value, label: `Last ${value}` })),
  },
  {
    key: 'signupMethod',
    label: 'Sign-in method',
    options: USER_SIGNUP_METHOD_FILTERS.map(value => ({ value, label: SIGNUP_METHOD_LABELS[value] })),
  },
  {
    key: 'verified',
    label: 'Email verified',
    options: [
      { value: 'yes', label: 'Verified' },
      { value: 'no', label: 'Not verified' },
    ],
  },
  {
    key: 'hasApiKey',
    label: 'API keys',
    options: [
      { value: 'yes', label: 'Has keys' },
      { value: 'no', label: 'No keys' },
    ],
  },
  {
    key: 'isInternal',
    label: 'Internal',
    options: [
      { value: 'yes', label: 'Internal' },
      { value: 'no', label: 'Not internal' },
    ],
  },
  {
    key: 'isSynthetic',
    label: 'Synthetic',
    options: [
      { value: 'yes', label: 'Synthetic' },
      { value: 'no', label: 'Not synthetic' },
    ],
  },
];

const ACTIVITY_WINDOWS = [
  { from: 'lastActiveFrom', to: 'lastActiveTo', label: 'Last active' },
  { from: 'firstValueFrom', to: 'firstValueTo', label: 'First value' },
] as const;
const ACTIVITY_WINDOW_PRESET_DAYS = ['7', '30', '90'] as const;

/** A preset window of whole UTC days ending at the start of tomorrow (UTC); the end is exclusive. */
export function presetActivityWindow(days: number, now = new Date()): { from: string; to: string } {
  const to = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return { from: new Date(to - days * 86_400_000).toISOString(), to: new Date(to).toISOString() };
}
/** Shown up front; the rest wait behind "Filter" until picked or set. */
const PRIMARY_FILTERS = new Set<string>(['status', 'plan', 'risk', 'signedUp']);
type ExtraFilter = Exclude<UsersFilterKey, 'emailDomain'> | 'organization' | 'tags';

/** The signup chart's window as chip text; the end is exclusive. */
export const formatCreatedWindow = (from: string | undefined, to: string | undefined) =>
  `${from ? new Date(from).toLocaleString() : 'any time'} to ${to ? new Date(to).toLocaleString() : 'now'}`;

/** The analytics drill-down's active window as chip text; both ends are inclusive UTC days. */
export const formatActiveWindow = (from: string | undefined, to: string | undefined) =>
  !from || !to || from === to ? `${from ?? to} UTC` : `${from} \u2013 ${to} UTC`;

const VERDICT_OPTIONS: FilterChipOption[] = USER_VERDICT_FILTERS.map(value => ({
  value,
  label: value === 'legit' ? 'Real' : capitalize(value),
}));

const AI_VERDICT_OPTIONS: FilterChipOption[] = [{ value: 'abuse', label: 'Likely abuse' }];

const FUNNEL_STEP_LABELS: Record<UserFunnelStep, string> = {
  signedUp: 'Signed up, no AI use',
  firstAction: 'First AI use, did not return',
  cameBack: 'Came back, not paid',
  paid: 'Paid',
};
const FUNNEL_STEP_OPTIONS: FilterChipOption[] = USER_FUNNEL_STEP_FILTERS.map(value => ({
  value,
  label: FUNNEL_STEP_LABELS[value],
}));

export function UsersToolbar({
  params,
  search,
  onSearchChange,
  onChange,
}: {
  params: UsersListParams;
  search: string;
  onSearchChange: (search: string) => void;
  onChange: (patch: Partial<UsersListParams>) => void;
}) {
  const [revealed, setRevealed] = useState<ReadonlySet<ExtraFilter>>(new Set());
  const organizations = useGetAllOrganizations({ filters: { personal: false } });
  const userTags = useGetUserTags();
  const adminRoles = useAdminRoleList();
  const { currentUser } = useUser();
  const oauthClients = useQuery({
    queryKey: [OAUTH_CLIENTS_QUERY_KEY],
    queryFn: fetchOAuthClients,
    enabled: hasAdminPermission(currentUser, 'support:read'),
  });

  // Offered once roles exist; a role id from a link stays removable even when it no longer resolves.
  const roleFilter = useMemo<SingleFilter | undefined>(() => {
    const roles = adminRoles.data ?? [];
    if (roles.length === 0 && !params.adminRole) return undefined;
    const options = roles.map(role => ({ value: role.id, label: role.name }));
    if (params.adminRole && !options.some(option => option.value === params.adminRole)) {
      options.push({
        value: params.adminRole,
        label: adminRoles.isLoading
          ? '...'
          : adminRoles.isError || !adminRoles.data
            ? 'Role unavailable'
            : 'Deleted role',
      });
    }
    return { key: 'adminRole', label: 'Admin role', options };
  }, [adminRoles.data, adminRoles.isLoading, adminRoles.isError, params.adminRole]);

  // Same shape for the client a sign-up came through; an id that no longer resolves shows as the raw id.
  const signupClientFilter = useMemo<SingleFilter | undefined>(() => {
    const clients = oauthClients.data ?? [];
    if (clients.length === 0 && !params.signupClient) return undefined;
    const options = clients.map(client => ({ value: client.clientId, label: client.name }));
    if (params.signupClient && !options.some(option => option.value === params.signupClient)) {
      options.push({ value: params.signupClient, label: oauthClients.isLoading ? '...' : params.signupClient });
    }
    return { key: 'signupClient', label: 'Signed up via', options };
  }, [oauthClients.data, oauthClients.isLoading, params.signupClient]);

  // The server refuses the Plan filter without the subscription read; a plan from a link stays removable.
  const offersPlan = meetsAdminPermissionRequirement(currentUser, CREDITS_PAGE_READ) || params.plan !== undefined;
  const singleFilters = useMemo<SingleFilter[]>(
    () => [
      ...SINGLE_FILTERS.filter(filter => filter.key !== 'plan' || offersPlan),
      ...(roleFilter ? [roleFilter] : []),
      ...(signupClientFilter ? [signupClientFilter] : []),
    ],
    [offersPlan, roleFilter, signupClientFilter]
  );

  const organizationOptions = useMemo<FilterChipOption[]>(
    () => [
      { value: 'Unassigned', label: 'No organization' },
      ...(organizations.data ?? []).map(organization => ({ value: organization.name, label: organization.name })),
    ],
    [organizations.data]
  );
  const tagOptions = useMemo<FilterChipOption[]>(
    () =>
      Array.from(new Set(['Admin', ...PREDEFINED_USER_TAGS, ...(userTags.data ?? [])])).map(tag => ({
        value: tag,
        label: tag,
      })),
    [userTags.data]
  );
  const selectedOrganizations = params.orgSearch.filter(name => name !== 'all');

  const isShown = (key: ExtraFilter) => PRIMARY_FILTERS.has(key) || revealed.has(key);
  const isSet = (key: ExtraFilter) =>
    key === 'organization'
      ? selectedOrganizations.length > 0
      : key === 'tags'
        ? params.tags.length > 0
        : params[key] !== undefined;
  const hidden: { key: ExtraFilter; label: string }[] = [
    ...singleFilters.filter(filter => !isShown(filter.key) && !isSet(filter.key)),
    ...(isShown('organization') || isSet('organization')
      ? []
      : [{ key: 'organization' as const, label: 'Organization' }]),
    ...(isShown('tags') || isSet('tags') ? [] : [{ key: 'tags' as const, label: 'Tags' }]),
    ...ACTIVITY_WINDOWS.filter(window => !isShown(window.from) && !isSet(window.from)).map(window => ({
      key: window.from,
      label: window.label,
    })),
  ];
  const activeFilters = countActiveFilters(params);
  const update = (patch: Partial<UsersListParams>) => onChange({ ...patch, page: 1 });

  return (
    <Stack gap={1.25} sx={adminFocusScope} data-testid="admin-users-toolbar">
      <Stack direction="row" alignItems="center" flexWrap="wrap" gap={1}>
        <AdminSearchInput
          value={search}
          onChange={onSearchChange}
          label="Search name, email, user ID or provider ID"
          data-testid="admin-users-search-input"
        />
        <Stack direction="row" alignItems="center" flexWrap="wrap" gap={1} sx={{ ml: { md: 'auto' } }}>
          <Typography level="body-sm" sx={{ color: 'admin.inkMuted', whiteSpace: 'nowrap' }}>
            Group by
          </Typography>
          <SegmentedControl
            aria-label="Group by"
            data-testid="admin-users-group-by"
            value={params.groupBy ?? 'none'}
            options={[
              { value: 'none', label: 'None' },
              { value: 'emailDomain', label: 'Email domain' },
            ]}
            onChange={value => onChange({ groupBy: value === 'emailDomain' ? 'emailDomain' : undefined, page: 1 })}
          />
        </Stack>
      </Stack>
      <Stack direction="row" alignItems="center" flexWrap="wrap" gap={0.75} data-testid="admin-users-filters">
        {singleFilters
          .filter(filter => isShown(filter.key) || isSet(filter.key))
          .map(filter => (
            <FilterChip
              key={filter.key}
              id={filter.key}
              label={filter.label}
              options={filter.options}
              value={params[filter.key]}
              // The chip's options are this filter's own values, so the key and value stay paired.
              onChange={value => update({ [filter.key]: value } as Partial<UsersListParams>)}
            />
          ))}
        {(isShown('organization') || isSet('organization')) && (
          <FilterChip
            multiple
            id="organization"
            label="Organization"
            options={organizationOptions}
            value={selectedOrganizations}
            onChange={names => update({ orgSearch: names.length > 0 ? names : ['all'] })}
          />
        )}
        {(isShown('tags') || isSet('tags')) && (
          <FilterChip
            multiple
            id="tags"
            label="Tags"
            options={tagOptions}
            value={params.tags}
            onChange={tags => update({ tags })}
          />
        )}
        {ACTIVITY_WINDOWS.filter(
          window => isShown(window.from) || isSet(window.from) || params[window.to] !== undefined
        ).map(window => {
          const from = params[window.from];
          const to = params[window.to];
          const isWindowSet = from !== undefined || to !== undefined;
          return (
            <FilterChip
              key={window.from}
              id={window.from}
              label={window.label}
              options={[
                ...ACTIVITY_WINDOW_PRESET_DAYS.map(days => ({ value: days, label: `Last ${days} days` })),
                ...(isWindowSet ? [{ value: 'window', label: formatCreatedWindow(from, to) }] : []),
              ]}
              value={isWindowSet ? 'window' : undefined}
              onChange={value => {
                if (value === undefined) {
                  update({ [window.from]: undefined, [window.to]: undefined });
                } else if (value !== 'window') {
                  const preset = presetActivityWindow(Number(value));
                  update({ [window.from]: preset.from, [window.to]: preset.to });
                }
              }}
            />
          );
        })}
        {params.emailDomain && (
          <FilterChip
            id="emailDomain"
            label="Domain"
            options={[{ value: params.emailDomain, label: params.emailDomain }]}
            value={params.emailDomain}
            onChange={value => update({ emailDomain: value })}
          />
        )}
        {(params.createdFrom || params.createdTo) && (
          <FilterChip
            id="createdWindow"
            label="Created"
            options={[{ value: 'window', label: formatCreatedWindow(params.createdFrom, params.createdTo) }]}
            value="window"
            onChange={value => {
              // Verdict and funnel step classify the created window, so they go with it.
              if (value === undefined) {
                update({
                  createdFrom: undefined,
                  createdTo: undefined,
                  verdict: undefined,
                  funnelStep: undefined,
                  ...CLEARED_ACQUISITION,
                });
              }
            }}
          />
        )}
        {params.verdict && (
          <FilterChip
            id="verdict"
            label="Verdict"
            options={VERDICT_OPTIONS}
            value={params.verdict}
            onChange={value => update({ verdict: USERS_SEARCH_PARSERS.verdict(value) })}
          />
        )}
        {params.country && (
          <FilterChip
            id="country"
            label="Country"
            options={[{ value: params.country, label: countryName(params.country) }]}
            value={params.country}
            onChange={value => update({ country: USERS_SEARCH_PARSERS.country(value) })}
          />
        )}
        {(params.activeFrom || params.activeTo) && (
          <FilterChip
            id="activeWindow"
            label="Active"
            options={[{ value: 'window', label: formatActiveWindow(params.activeFrom, params.activeTo) }]}
            value="window"
            onChange={value => {
              if (value === undefined) update({ activeFrom: undefined, activeTo: undefined });
            }}
          />
        )}
        {params.funnelStep && (
          <FilterChip
            id="funnelStep"
            label="Funnel"
            options={FUNNEL_STEP_OPTIONS}
            value={params.funnelStep}
            onChange={value => update({ funnelStep: USERS_SEARCH_PARSERS.funnelStep(value) })}
          />
        )}
        {(params.acqSource || params.acqUnattributed) && (
          <FilterChip
            id="acquisition"
            label="Acquisition"
            options={[{ value: 'row', label: acquisitionLabel(params) }]}
            value="row"
            onChange={value => {
              if (value === undefined) update(CLEARED_ACQUISITION);
            }}
          />
        )}
        {params.aiVerdict && (
          <FilterChip
            id="aiVerdict"
            label="AI advisory"
            options={AI_VERDICT_OPTIONS}
            value={params.aiVerdict}
            onChange={value => update({ aiVerdict: USERS_SEARCH_PARSERS.aiVerdict(value) })}
          />
        )}
        {hidden.length > 0 && (
          <Dropdown>
            <MenuButton
              size="sm"
              variant="plain"
              startDecorator={<AddIcon sx={{ fontSize: 16 }} />}
              data-testid="admin-users-add-filter-btn"
              sx={{
                ...adminFocus,
                minHeight: 30,
                height: 30,
                fontSize: 13,
                color: 'admin.inkMuted',
                borderRadius: '8px',
              }}
            >
              Filter
            </MenuButton>
            <Menu size="sm" placement="bottom-start" sx={{ zIndex: 1300 }}>
              {hidden.map(filter => (
                <MenuItem
                  key={filter.key}
                  data-testid={`admin-users-add-filter-${filter.key}`}
                  onClick={() => setRevealed(current => new Set([...current, filter.key]))}
                >
                  {filter.label}
                </MenuItem>
              ))}
            </Menu>
          </Dropdown>
        )}
        {activeFilters > 0 && (
          <Button
            size="sm"
            variant="plain"
            data-testid="admin-users-clear-filters-btn"
            onClick={() => {
              setRevealed(new Set());
              onChange(CLEARED_FILTER_PARAMS);
            }}
            sx={{ ...adminFocus, minHeight: 30, height: 30, fontSize: 13, color: 'admin.link' }}
          >
            Clear filters
          </Button>
        )}
      </Stack>
    </Stack>
  );
}
