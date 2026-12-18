import { useServerSettings } from '@client/app/contexts/UserSettingsContext';
import { useSettingsFromServer } from '@client/app/hooks/data/settings';

/** The admin setting that switches core's own tutorials on. */
export const CORE_TUTORIALS_SETTING = 'EnableCoreTutorials';

export interface TutorialsEnabledOptions {
  /** Whether this user may see the host's tutorials at all. A premium host passes its own access check. */
  hasAccess?: boolean;
  /** Every one of these admin settings must be on. Defaults to core's own switch. */
  settings?: readonly string[];
}

function allOn(
  serverSettings: readonly { settingName: string; settingValue?: unknown }[] | undefined,
  settings: readonly string[]
) {
  return settings.every(
    name => String(serverSettings?.find(setting => setting.settingName === name)?.settingValue).toLowerCase() === 'true'
  );
}

/** The guided tutorials show for a user with access, once an admin has switched on every setting they depend on. */
export function useTutorialsEnabled({
  hasAccess = true,
  settings = [CORE_TUTORIALS_SETTING],
}: TutorialsEnabledOptions = {}): boolean {
  const { serverSettings } = useServerSettings();
  return hasAccess && allOn(serverSettings, settings);
}

/** False while the settings load, so an off answer is final. */
export function useCoreTutorialsOff(): boolean {
  const { data, isError } = useSettingsFromServer();
  return isError || (data !== undefined && !allOn(data, [CORE_TUTORIALS_SETTING]));
}
