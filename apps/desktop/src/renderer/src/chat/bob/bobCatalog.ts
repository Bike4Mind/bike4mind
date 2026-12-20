import type { BobCustomReader } from '@shared/bob';

export interface BobPack {
  id: string;
  label: string;
  readers: readonly string[];
}

const SKEPTIC = 'iris';

/** Bob's panels a start or a custom panel may name, with the shipped readers each one sends. */
export const BOB_PACKS: readonly BobPack[] = [
  {
    id: 'consumer-app-v1',
    label: 'Consumer app visitors panel',
    readers: ['esi', 'lukas', 'mira', 'tariq', 'hollis', SKEPTIC],
  },
  { id: 'panel-v2', label: 'B2B SaaS buying committee', readers: ['dex', 'marcy', 'raj', 'hank', 'diane', SKEPTIC] },
  {
    id: 'public-service-v1',
    label: 'Public-service recruitment panel',
    readers: ['rosa', 'marcus', 'priya', 'gloria', 'theo', SKEPTIC],
  },
  {
    id: 'build-review-v1',
    label: 'In-progress build review',
    readers: ['quinn', 'omar', 'lena', 'nia', 'gil', SKEPTIC],
  },
  {
    id: 'b2c-games-v1',
    label: 'Game players panel',
    readers: ['ingrid', 'kenji', 'hana', 'bastien', 'adaeze', SKEPTIC],
  },
  {
    id: 'b2c-games-strategy-v1',
    label: 'Strategy and sim players panel',
    readers: ['ingrid', 'rafael', 'joaquin', 'tevita', 'thandi', SKEPTIC],
  },
  { id: 'ecommerce-v1', label: 'Online shoppers panel', readers: ['nadia', 'kofi', 'ruth', 'mateo', 'wen', SKEPTIC] },
  {
    id: 'news-commentary-v1',
    label: 'News and commentary readers panel',
    readers: ['imani', 'soren', 'dewi', 'callum', 'noor', SKEPTIC],
  },
  { id: 'web-designers-v1', label: 'Web designers panel', readers: ['oren', 'juno', 'beck', 'ama', 'ines', SKEPTIC] },
];

export const DEFAULT_PACK_ID = 'consumer-app-v1';
export const PANEL_READERS_MIN = 3;
export const PANEL_READERS_MAX = 6;

const packById = new Map(BOB_PACKS.map(pack => [pack.id, pack]));

export const findPack = (id: string): BobPack | undefined => packById.get(id);
export const isCustomPanelId = (id: string) => id.startsWith('cpanel-');
export const isCustomReaderId = (id: string) => id.startsWith('custom-');
export const shippedReaderName = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

export function baseLabel(id: string): string {
  if (id === 'own') return 'Your own actions';
  return findPack(id)?.label ?? id;
}

/** Every shipped reader once, under the first panel that sends it. */
export const SHIPPED_READERS: readonly { id: string; name: string; pack: string }[] = (() => {
  const seen = new Map<string, { id: string; name: string; pack: string }>();
  for (const pack of BOB_PACKS) {
    for (const id of pack.readers) {
      if (!seen.has(id)) seen.set(id, { id, name: shippedReaderName(id), pack: pack.label });
    }
  }
  return [...seen.values()];
})();

export function readerNamesOf(readers: readonly BobCustomReader[] | null): Map<string, string> {
  return new Map((readers ?? []).map(reader => [reader.id, reader.name]));
}

export function readerNameOf(id: string, names: Map<string, string>): string {
  if (isCustomReaderId(id)) return names.get(id) ?? 'A reader of yours';
  return shippedReaderName(id);
}
