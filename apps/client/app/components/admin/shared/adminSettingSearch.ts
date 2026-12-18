import { allSettingDefinitions, type SettingDefinition } from '@bike4mind/common';
import { HOME_BY_KEY } from '../settingHomes';
import { MODEL_SETTINGS_ONLY_KEYS } from '../Models/Settings/modelSettingsKeys';

const MAX_RESULTS = 8;

// Lower is better: a name or key hit outranks a description hit, which outranks a category hit.
const RANK_EXACT = 0;
const RANK_NAME_OR_KEY = 1;
const RANK_DESCRIPTION = 2;
const RANK_CATEGORY = 3;

/** Whether the Settings tab renders an editor for this key, i.e. whether a deep link can land on it. */
const isEditableInSettingsTab = (definition: SettingDefinition<string>, hiddenKeys: ReadonlySet<string>): boolean =>
  !definition.hideFromSettingsList &&
  !hiddenKeys.has(definition.key) &&
  !HOME_BY_KEY.has(definition.key) &&
  !(MODEL_SETTINGS_ONLY_KEYS as ReadonlySet<string>).has(definition.key);

// Every token must hit some field; the rank is that of the weakest field any token needed.
const rankDefinition = (definition: SettingDefinition<string>, tokens: string[]): number | undefined => {
  const name = definition.name.toLowerCase();
  const key = definition.key.toLowerCase();
  const description = definition.description.toLowerCase();
  const category = (definition.category ?? '').toLowerCase();
  const phrase = tokens.join(' ');
  if (name === phrase || key === phrase) return RANK_EXACT;
  let worst = RANK_NAME_OR_KEY;
  for (const token of tokens) {
    if (name.includes(token) || key.includes(token)) continue;
    if (description.includes(token)) worst = Math.max(worst, RANK_DESCRIPTION);
    else if (category.includes(token)) worst = Math.max(worst, RANK_CATEGORY);
    else return undefined;
  }
  return worst;
};

/** Settings matching `query` (name, key, description, category), best matches first. Client-only, no API call. */
export const searchAdminSettings = (
  query: string,
  hiddenKeys: ReadonlySet<string>
): Array<SettingDefinition<string>> => {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  return allSettingDefinitions()
    .filter(definition => isEditableInSettingsTab(definition, hiddenKeys))
    .flatMap(definition => {
      const rank = rankDefinition(definition, tokens);
      return rank === undefined ? [] : [{ definition, rank }];
    })
    .sort((a, b) => a.rank - b.rank || a.definition.name.localeCompare(b.definition.name))
    .slice(0, MAX_RESULTS)
    .map(({ definition }) => definition);
};
