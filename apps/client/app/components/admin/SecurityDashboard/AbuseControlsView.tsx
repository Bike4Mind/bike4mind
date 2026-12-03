import { useMemo } from 'react';
import { Link, Stack, Typography } from '@mui/joy';
import {
  ABUSE_CONTROL_GROUPS,
  API_SERVICE_GROUPS,
  allSettingDefinitions,
  isBlankSettingValue,
  settingsMap,
  type AbuseControlGroup,
  type SettingDefinition,
  type SettingKey,
} from '@bike4mind/common';
import { useSettingsFromServer } from '@client/app/hooks/data/settings';
import { useUser } from '@client/app/contexts/UserContext';
import AdminSchemaSettingField from '../AdminSchemaSettingField';
import AdminStringListSettingField from '../AdminStringListSettingField';
import { SectionHeading } from '../InviteCenter/shared/SettingBlocks';
import { SettingKeyRow } from '../InviteCenter/shared/SettingKeyRow';
import { useStoredByKey } from '../InviteCenter/shared/useStoredByKey';
import { SettingsDraftProvider } from '../SettingsDraftProvider';
import { fullAdminOnlySettingNote } from '../adminSettingLock';
import { getStructuredSetting } from '../schemaSettingForm';
import { HOME_BY_KEY } from '../settingHomes';
import { useOpenSettingHome } from '../useOpenSettingHome';
import { useStageHiddenSettingKeys } from '../useStageHiddenSettingKeys';
import { leavesAdminSettingsPage } from '../shared/adminTabSwitches';
import {
  ErrorState,
  Fact,
  LoadingState,
  SectionCard,
  SettingsSection,
  StatusChip,
  missingAdminPermissionFor,
} from '../shared';
import { SettingFieldRow } from '../shared/SettingFieldRow';
import { SECURITY_VIEW_PARAM } from '../securityDashboardSearch';
import { ABUSE_CONTROL_EXTERNAL_LEVERS, EXTERNAL_LEVER_KIND_LABELS } from './abuseControlExternalLevers';

const GROUP_COPY: Record<AbuseControlGroup, { title: string; description: string }> = {
  signup: {
    title: 'Signup',
    description: 'Who can register, and how new signups are screened, held and granted credits.',
  },
  spend: {
    title: 'Spend',
    description: 'Caps and monitors on what new and free accounts, and each provider, can cost per window.',
  },
  payments: {
    title: 'Payments',
    description: 'Card-testing and fraud checks on checkout and refunds.',
  },
  traffic: {
    title: 'Traffic',
    description: 'Rate limits, one-time-code limits, API key trust and automatic containment.',
  },
};

const UNGROUPED = 'ungrouped';
const SETTINGS_ACCESS = 'settings:manage';

/** Leaving the Abuse controls view for another Security view also discards staged edits. */
export const leavesAbuseControlsView = (
  current: { pathname: string; search: object },
  next: { pathname: string; search: object }
) => {
  const view = (search: object) =>
    SECURITY_VIEW_PARAM in search ? (search as Record<string, unknown>)[SECURITY_VIEW_PARAM] : undefined;
  return leavesAdminSettingsPage(current, next) || view(current.search) !== view(next.search);
};

type Definition = SettingDefinition<string>;

const compact = (value: unknown): string => {
  if (value === undefined || value === null || value === '') return 'not set';
  if (typeof value === 'number') return value.toLocaleString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
};

const isCore = (key: string): key is SettingKey => Object.hasOwn(settingsMap, key);

const groupName = (id: string): string =>
  id === UNGROUPED ? 'General' : (Object.values(API_SERVICE_GROUPS).find(group => group.id === id)?.name ?? id);

const orderOf = (definition: Definition) => (definition.order as number | undefined) ?? 0;

function ReadOnlyRow({
  definition,
  testId,
  value,
  note,
  action,
}: {
  definition: Definition;
  testId: string;
  value: string;
  note?: string;
  action?: React.ReactNode;
}) {
  return (
    <SettingFieldRow data-testid={testId}>
      <Stack gap={0.5}>
        <Typography level="title-sm" sx={{ color: 'admin.ink' }}>
          {definition.name}
        </Typography>
        <Typography level="body-sm" sx={{ color: 'text.secondary' }}>
          {definition.description}
        </Typography>
        <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }} data-testid={`${testId}-value`}>
          {value}
        </Typography>
        {note && (
          <Typography level="body-xs" sx={{ color: 'admin.inkMuted' }} data-testid={`${testId}-note`}>
            {note}
          </Typography>
        )}
        {action}
      </Stack>
    </SettingFieldRow>
  );
}

export function AbuseControlsView() {
  const { currentUser } = useUser();
  const settings = useSettingsFromServer();
  const storedByKey = useStoredByKey(settings.data);
  const hiddenKeys = useStageHiddenSettingKeys();
  const openSettingHome = useOpenSettingHome();
  const missingAccess = missingAdminPermissionFor(currentUser, SETTINGS_ACCESS);
  const canEdit = missingAccess === null;

  const byGroup = useMemo(() => {
    const result = new Map<AbuseControlGroup, Map<string, Definition[]>>(
      ABUSE_CONTROL_GROUPS.map(group => [group, new Map()])
    );
    for (const definition of allSettingDefinitions()) {
      if (!definition.abuseControl) continue;
      if (hiddenKeys.has(definition.key)) continue;
      if (definition.dependsOn) {
        const parent = definition.dependsOn;
        const parentValue = storedByKey.get(parent);
        const parentDefault = isCore(parent) ? settingsMap[parent].defaultValue : undefined;
        const isParentOn = parentValue !== undefined ? String(parentValue) === 'true' : parentDefault === true;
        if (!isParentOn) continue;
      }
      const subgroups = result.get(definition.abuseControl);
      const subgroup = definition.group ?? UNGROUPED;
      subgroups?.set(subgroup, [...(subgroups.get(subgroup) ?? []), definition]);
    }
    return result;
  }, [hiddenKeys, storedByKey]);

  const renderRow = (definition: Definition, index: number) => {
    const key = definition.key;
    const testId = `abuse-controls-row-${key}`;
    const stored = storedByKey.get(key);
    const home = HOME_BY_KEY.get(key);

    if (!canEdit) {
      return (
        <ReadOnlyRow
          key={key}
          definition={definition}
          testId={testId}
          value={`Default: ${compact(definition.defaultValue)}`}
          note="The current value needs settings access."
        />
      );
    }
    if (home) {
      return (
        <ReadOnlyRow
          key={key}
          definition={definition}
          testId={testId}
          value={`Current: ${compact(stored ?? definition.defaultValue)}`}
          action={
            <Link
              level="body-sm"
              component="button"
              type="button"
              sx={{ alignSelf: 'flex-start' }}
              onClick={() => openSettingHome(home)}
              data-testid={`abuse-controls-home-link-${key}`}
            >
              Edited on {home.label}
            </Link>
          }
        />
      );
    }
    if (!isCore(key)) {
      return (
        <ReadOnlyRow
          key={key}
          definition={definition}
          testId={testId}
          value={`Current: ${compact(stored ?? definition.defaultValue)}`}
        />
      );
    }
    const core = settingsMap[key] as Definition;
    if (core.type === 'object') {
      const storedValue = stored ?? core.defaultValue;
      const fieldKey = `${key}-${JSON.stringify(storedValue)}`;
      if (key === 'blockedEmailDomains') {
        return (
          <AdminStringListSettingField
            key={fieldKey}
            index={index}
            setting={settingsMap[key]}
            storedValue={storedValue}
            hideAbuseBadge
          />
        );
      }
      const structured = getStructuredSetting(key);
      if (structured) {
        return (
          <AdminSchemaSettingField
            key={fieldKey}
            index={index}
            setting={settingsMap[key]}
            structured={structured}
            storedValue={storedValue}
            hideAbuseBadge
          />
        );
      }
      return (
        <ReadOnlyRow
          key={key}
          definition={definition}
          testId={testId}
          value={`Current: ${compact(storedValue)}`}
          note="This setting has no editor in the admin."
        />
      );
    }
    return (
      <SettingKeyRow
        key={key}
        settingKey={key}
        stored={core.clearDeletesRow && isBlankSettingValue(stored) ? undefined : stored}
        index={index}
        testIdPrefix="abuse-controls"
        hideAbuseBadge
        lockedNote={fullAdminOnlySettingNote(currentUser, key)}
      />
    );
  };

  if (settings.isLoading && canEdit)
    return <LoadingState label="Loading abuse controls" testId="abuse-controls-loading" />;
  if (settings.isError && canEdit) {
    return (
      <ErrorState
        message="Abuse controls could not be loaded."
        onRetry={() => void settings.refetch()}
        retrying={settings.isFetching}
      />
    );
  }

  const content = (
    <Stack gap={2} data-testid="abuse-controls-view">
      {!canEdit && (
        <Typography level="body-sm" sx={{ color: 'text.secondary' }} data-testid="abuse-controls-readonly-note">
          {missingAccess}. These controls are read-only for you, and current values need settings access.
        </Typography>
      )}
      {ABUSE_CONTROL_GROUPS.map(group => {
        const subgroups = [...(byGroup.get(group)?.entries() ?? [])];
        return (
          <SettingsSection
            key={group}
            component="section"
            sx={{ mb: 0 }}
            data-testid={`abuse-controls-${group}-section`}
          >
            <SectionHeading title={GROUP_COPY[group].title} description={GROUP_COPY[group].description} />
            <Stack gap={2}>
              {subgroups.map(([subgroup, definitions]) => (
                <Stack key={subgroup} component="section" gap={1} data-testid={`abuse-controls-${group}-${subgroup}`}>
                  <Typography level="title-sm" component="h3" sx={{ color: 'admin.ink' }}>
                    {groupName(subgroup)}
                  </Typography>
                  <Stack gap={1}>{[...definitions].sort((a, b) => orderOf(a) - orderOf(b)).map(renderRow)}</Stack>
                </Stack>
              ))}
            </Stack>
          </SettingsSection>
        );
      })}
      <SectionCard title="Set outside the admin" data-testid="abuse-controls-external-section">
        {ABUSE_CONTROL_EXTERNAL_LEVERS.map(lever => (
          <Fact key={lever.name} label={lever.name} data-testid={`abuse-controls-external-${lever.name}`}>
            <Stack direction="row" gap={1} flexWrap="wrap" alignItems="center">
              <StatusChip
                tone="neutral"
                label={`${GROUP_COPY[lever.group].title}: ${EXTERNAL_LEVER_KIND_LABELS[lever.kind]}`}
              />
              <span>{lever.where}</span>
            </Stack>
          </Fact>
        ))}
      </SectionCard>
    </Stack>
  );

  return canEdit ? (
    <SettingsDraftProvider isLeaving={leavesAbuseControlsView}>{content}</SettingsDraftProvider>
  ) : (
    content
  );
}
