import { describe, expect, it } from 'vitest';
import { STUDIO_COMPOSITION_LIMITS } from '@bike4mind/common';
import { addCharacters, removeCharacter, renameCharacter } from './characterEdits';

const fileId = (n: number) => n.toString(16).padStart(24, '0');

describe('characterEdits', () => {
  it('names a new character from its file and skips images already in the kit', () => {
    const first = addCharacters([], [{ id: fileId(1), fileName: 'hero_shot-2.png' }]);
    expect(first).toEqual([{ id: expect.stringMatching(/^character-/), name: 'hero shot 2', fileId: fileId(1) }]);
    const again = addCharacters(first, [{ id: fileId(1) }, { id: fileId(2) }]);
    expect(again.map(character => character.fileId)).toEqual([fileId(1), fileId(2)]);
    expect(again[1].name).toBe('Character');
  });

  it('stops at the kit cap', () => {
    const files = Array.from({ length: STUDIO_COMPOSITION_LIMITS.brandCharactersMax + 3 }, (_, i) => ({
      id: fileId(i + 1),
    }));
    expect(addCharacters([], files)).toHaveLength(STUDIO_COMPOSITION_LIMITS.brandCharactersMax);
  });

  it('keeps the old name on a blank rename, and removes by id', () => {
    const kit = [{ id: 'character-a', name: 'Ada', fileId: fileId(1) }];
    expect(renameCharacter(kit, 'character-a', '   ')[0].name).toBe('Ada');
    expect(renameCharacter(kit, 'character-a', ' Grace ')[0].name).toBe('Grace');
    expect(removeCharacter(kit, 'character-a')).toEqual([]);
  });
});
