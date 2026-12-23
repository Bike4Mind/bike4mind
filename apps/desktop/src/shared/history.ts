export type LocalHistoryKind = 'session' | 'page';

export interface LocalHistoryResult {
  id: string;
  kind: LocalHistoryKind;
  sessionId: string;
  title: string;
  url?: string;
  snippet: string;
  capturedAt: string;
}

/** A message search hit: the chat's mode and archive state ride along for the sidebar. */
export interface LocalMessageSearchResult extends LocalHistoryResult {
  mode: string;
  archived: boolean;
}

export interface LocalHistoryState {
  entries: number;
}
