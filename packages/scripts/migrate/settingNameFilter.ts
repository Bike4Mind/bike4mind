/**
 * An AdminSettings filter on a row name SettingKey does not list: a retired or renamed key, an
 * object-valued row such as llmModelConfigurations, or a script's own lease row. `fields` holds
 * further conditions, e.g. on a settingValue that is not the string IAdminSettings declares.
 */
export function settingNameFilter(
  settingName: string | { $in: readonly string[] },
  fields: Record<string, unknown> = {}
): Record<string, unknown> {
  return { ...fields, settingName };
}
