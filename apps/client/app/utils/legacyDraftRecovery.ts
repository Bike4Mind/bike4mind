import { z } from 'zod';
import type { StateStorage } from 'zustand/middleware';
import { randomUuid } from '@bike4mind/common';
import { CHAT_INPUT_DRAFTS_STORAGE_KEY } from './identityScopedStorage';

/** Opaque, unowned snapshots. Ordinary sign-in, composers and logout never read or remove them. */
export const LEGACY_DRAFT_QUARANTINE_PREFIX = 'legacy-chat-draft-quarantine:';
const draftsSchema = z.record(z.string(), z.string());
const persistedSchema = z.object({
  state: z.object({ drafts: draftsSchema, draftsOwnerId: z.string().nullable().optional() }),
  version: z.literal(0).optional(),
});
// Only a fully understood empty envelope has no unknown work to preserve.
const emptyPersistedSchema = z
  .object({
    state: z
      .object({
        drafts: draftsSchema.refine(drafts => Object.keys(drafts).length === 0),
        draftsOwnerId: z.null().optional(),
      })
      .strict(),
    version: z.literal(0).optional(),
  })
  .strict();

function readPersisted(raw: string) {
  try {
    return persistedSchema.safeParse(JSON.parse(raw));
  } catch {
    return null;
  }
}

function preserveSnapshot(snapshot: string): void {
  // Separate keys avoid overwriting a different tab's snapshot. Repeated recovery deduplicates
  // byte-identical snapshots; no age or count policy may discard unknown-owner work.
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(LEGACY_DRAFT_QUARANTINE_PREFIX) && localStorage.getItem(key) === snapshot) return;
  }
  const key = LEGACY_DRAFT_QUARANTINE_PREFIX + randomUuid();
  localStorage.setItem(key, snapshot);
  if (localStorage.getItem(key) !== snapshot) throw new Error('Legacy draft preservation was not durable');
}

/** Completes durable preservation BEFORE an active draft map may be replaced. Never assigns an owner. */
export function preserveUnownedDrafts(drafts: unknown): void {
  const parsed = draftsSchema.safeParse(drafts);
  const raw = localStorage.getItem(CHAT_INPUT_DRAFTS_STORAGE_KEY);
  if (raw !== null) preserveSnapshot(raw);
  // Preserve current memory too if its draft map differs from the durable record.
  const stored = raw === null ? null : readPersisted(raw);
  if (!parsed.success) {
    if (raw === null) throw new Error('Unreadable drafts have no durable recovery snapshot');
    return;
  }
  if (!stored?.success || JSON.stringify(stored.data.state.drafts) !== JSON.stringify(parsed.data)) {
    preserveSnapshot(JSON.stringify({ state: { drafts: parsed.data, draftsOwnerId: null } }));
  }
}

/** A failed preservation leaves the unknown payload here; logout must clear its other caches anyway. */
export function canRemoveActiveDraftStorage(): boolean {
  try {
    prepareActiveDraftWrite();
    return true;
  } catch {
    return false;
  }
}

/** Guard the raw durable record, independently of hydration or the current memory map. */
export function prepareActiveDraftWrite(): void {
  const raw = localStorage.getItem(CHAT_INPUT_DRAFTS_STORAGE_KEY);
  if (raw === null) return;
  const parsed = readPersisted(raw);
  if (parsed?.success && parsed.data.state.draftsOwnerId) return;
  try {
    if (emptyPersistedSchema.safeParse(JSON.parse(raw)).success) return;
  } catch {
    // Malformed JSON is opaque work, not an empty draft map.
  }
  preserveSnapshot(raw);
}

/** Every persist write, including transient/error-state writes, crosses the same durable gate. */
export const legacySafeDraftStorage: StateStorage = {
  getItem: () => {
    try {
      prepareActiveDraftWrite();
      const raw = localStorage.getItem(CHAT_INPUT_DRAFTS_STORAGE_KEY);
      if (raw === null) return null;
      const parsed = readPersisted(raw);
      // Never hydrate invalid maps, owner types, or unknown store actions into the live store.
      return parsed?.success
        ? JSON.stringify({
            state: { drafts: parsed.data.state.drafts, draftsOwnerId: parsed.data.state.draftsOwnerId ?? null },
            version: 0,
          })
        : null;
    } catch {
      // Leave raw storage untouched. claimDrafts reports the blocked recovery to the user.
      return null;
    }
  },
  setItem: (name, value) => {
    try {
      prepareActiveDraftWrite();
    } catch {
      // A Zustand error-state update must not overwrite the very record it describes.
      return;
    }
    localStorage.setItem(name, value);
  },
  removeItem: name => {
    try {
      prepareActiveDraftWrite();
    } catch {
      return;
    }
    localStorage.removeItem(name);
  },
};
