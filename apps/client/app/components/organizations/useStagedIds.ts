import { useState } from 'react';

/** A list of ids edited locally against the persisted list, with the count and reset a save bar needs. */
export const useStagedIds = (current: readonly string[]) => {
  const [selected, setSelected] = useState<string[]>([...current]);

  // Resync when the persisted set changes underneath us. The PUTs are FULL REPLACES, so without this
  // a stale `selected` would (a) display the wrong roster and (b) mark itself dirty on its own - one
  // click then silently removes whoever was added elsewhere. Adjust-during-render rather than an
  // effect so the first paint after a refetch is already correct.
  const currentKey = [...current].sort().join(',');
  const [syncedKey, setSyncedKey] = useState(currentKey);
  if (currentKey !== syncedKey) {
    setSyncedKey(currentKey);
    setSelected([...current]);
  }

  // Ids added plus ids removed: the number the save bar reports.
  const changeCount =
    selected.filter(id => !current.includes(id)).length + current.filter(id => !selected.includes(id)).length;

  return { selected, setSelected, changeCount, discard: () => setSelected([...current]) };
};
