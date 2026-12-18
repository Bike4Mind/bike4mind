import { join } from 'node:path';
import { PreferenceFile } from '../preferenceFile';

export type MessageSearchPreferenceValue = {
  /** Absent until the user chooses, so a later change to the default still reaches them. */
  messageSearch?: boolean;
  nudgeDismissed?: boolean;
};

export function parseMessageSearchPreference(value: unknown): MessageSearchPreferenceValue {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    ...(typeof record.messageSearch === 'boolean' ? { messageSearch: record.messageSearch } : {}),
    ...(record.nudgeDismissed === true ? { nudgeDismissed: true } : {}),
  };
}

export type MessageSearchPreference = PreferenceFile<MessageSearchPreferenceValue>;

export function createMessageSearchPreference(dataDirectory: string): MessageSearchPreference {
  return new PreferenceFile(join(dataDirectory, 'message-search.json'), parseMessageSearchPreference, 'MESSAGE_SEARCH');
}
