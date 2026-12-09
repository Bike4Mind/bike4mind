import { STUDIO_COMPOSITION_LIMITS, randomUuid, type StudioCharacter } from '@bike4mind/common';

/** Pure edits on a production's brand kit characters; mirrors web Studio's characterEdits.ts. */

const { brandCharactersMax, characterNameMaxLength } = STUDIO_COMPOSITION_LIMITS;

const nameFromFile = (fileName: string | undefined): string =>
  (fileName ?? '')
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .slice(0, characterNameMaxLength) || 'Character';

/** Adds one character per picked image not already a character, up to the kit's cap. */
export const addCharacters = (
  characters: readonly StudioCharacter[],
  files: readonly { id: string; fileName?: string }[]
): StudioCharacter[] => {
  const added = files
    .filter(file => !characters.some(character => character.fileId === file.id))
    .map(file => ({ id: `character-${randomUuid()}`, name: nameFromFile(file.fileName), fileId: file.id }));
  return [...characters, ...added].slice(0, brandCharactersMax);
};

/** A blank name keeps the old one: names are required. */
export const renameCharacter = (
  characters: readonly StudioCharacter[],
  characterId: string,
  name: string
): StudioCharacter[] => {
  const trimmed = name.trim().slice(0, characterNameMaxLength);
  return characters.map(character =>
    character.id === characterId && trimmed ? { ...character, name: trimmed } : character
  );
};

export const removeCharacter = (characters: readonly StudioCharacter[], characterId: string): StudioCharacter[] =>
  characters.filter(character => character.id !== characterId);
