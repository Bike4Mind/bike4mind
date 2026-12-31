import { useEffect, useState, type MutableRefObject } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import IconButton from '@mui/joy/IconButton';
import Input from '@mui/joy/Input';
import Stack from '@mui/joy/Stack';
import Typography from '@mui/joy/Typography';
import {
  STUDIO_COMPOSITION_LIMITS,
  withProductLook,
  type StudioBrandKit,
  type StudioCharacter,
} from '@bike4mind/common';
import type { ProductionDetail, ProductionsApi } from '@shared/productions';
import { CloseIcon } from '../../icons';
import { studioColor, studioRadius } from '../design/studioTokens';
import { addCharacters, removeCharacter, renameCharacter } from './characterEdits';
import { FieldLabel, PlanningSection, useReportStatus } from './FieldSaveStatus';
import { LibraryThumb } from './LibraryThumb';
import { useLibraryPicker } from './LibraryPicker';
import { useFieldAutosave, type FieldSaveStatus } from './useFieldAutosave';

const { brandColorsMax, brandProductFilesMax, brandCharactersMax, characterNameMaxLength } = STUDIO_COMPOSITION_LIMITS;

const DEFAULT_NEW_COLOR = '#3366FF';

function CharacterNameInput({
  character,
  disabled,
  onRename,
}: {
  character: StudioCharacter;
  disabled: boolean;
  onRename: (name: string) => void;
}) {
  const [draft, setDraft] = useState(character.name);
  useEffect(() => setDraft(character.name), [character.name]);
  return (
    <Input
      size="sm"
      value={draft}
      disabled={disabled}
      onChange={event => setDraft(event.target.value)}
      onBlur={() => {
        if (!draft.trim()) setDraft(character.name);
        else if (draft !== character.name) onRename(draft);
      }}
      onKeyDown={event => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur();
      }}
      slotProps={{
        input: {
          maxLength: characterNameMaxLength,
          'aria-label': `Name of ${character.name}`,
          'data-testid': `production-brand-kit-character-name-${character.id}-input`,
        },
      }}
      sx={{ flex: 1, minWidth: 0 }}
    />
  );
}

export function BrandKitPanel({
  api,
  detail,
  onSaved,
  paused = false,
  onStatusChange,
  flushRef,
}: {
  api: Pick<ProductionsApi, 'updateBrandKit' | 'libraryImages' | 'image'>;
  detail: ProductionDetail;
  onSaved: (next: ProductionDetail) => void;
  paused?: boolean;
  onStatusChange?: (status: FieldSaveStatus) => void;
  flushRef?: MutableRefObject<(() => Promise<string | null>) | null>;
}) {
  const {
    value: kit,
    set,
    status,
    flush,
  } = useFieldAutosave(
    detail.brandKit,
    async next => {
      const result = await api.updateBrandKit({ id: detail.id, brandKit: next });
      if (result.ok) onSaved(result.value);
      return result;
    },
    paused
  );
  useReportStatus(status, onStatusChange);
  useEffect(() => {
    if (!flushRef) return;
    flushRef.current = flush;
    return () => {
      flushRef.current = null;
    };
  }, [flushRef, flush]);
  const { pick, picker } = useLibraryPicker(api);
  const [newColor, setNewColor] = useState(DEFAULT_NEW_COLOR);

  const patch = (changes: Partial<StudioBrandKit>) => set(current => ({ ...current, ...changes }));

  const pickLogo = () =>
    pick({
      title: 'Choose the logo',
      multiple: false,
      onPicked: ([image]) => image && patch({ logoFileId: image.id }),
    });

  const pickProducts = () =>
    pick({
      title: 'Add product images',
      multiple: true,
      onPicked: images =>
        set(current => {
          const added = images.map(image => image.id).filter(id => !current.productFileIds.includes(id));
          return { ...current, productFileIds: [...current.productFileIds, ...added].slice(0, brandProductFilesMax) };
        }),
    });

  const pickCharacters = () =>
    pick({
      title: 'Add characters',
      multiple: true,
      onPicked: images => set(current => ({ ...current, characters: addCharacters(current.characters, images) })),
    });

  const addColor = () => {
    const color = newColor.toUpperCase();
    set(current =>
      current.colors.some(existing => existing.toUpperCase() === color) || current.colors.length >= brandColorsMax
        ? current
        : { ...current, colors: [...current.colors, color] }
    );
  };

  const removeLogo = () =>
    set(current => {
      const { logoFileId: _logo, ...rest } = current;
      return rest;
    });

  const setFont = (font: string) =>
    set(current => {
      const { fontFamily: _font, ...rest } = current;
      return font.trim() ? { ...rest, fontFamily: font } : rest;
    });

  return (
    <PlanningSection label="Brand kit" testId="production-brand-kit-panel">
      <Stack spacing={0.5}>
        <FieldLabel>Logo</FieldLabel>
        <Stack direction="row" spacing={1.5} alignItems="center">
          {kit.logoFileId && (
            <LibraryThumb
              api={api}
              fileId={kit.logoFileId}
              label="Logo"
              size={56}
              onRemove={removeLogo}
              disabled={paused}
              testId="production-brand-kit-logo"
            />
          )}
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={pickLogo}
            disabled={paused}
            data-testid="production-brand-kit-logo-btn"
          >
            {kit.logoFileId ? 'Replace' : 'Choose from Library'}
          </Button>
        </Stack>
      </Stack>

      <Stack spacing={0.5}>
        <FieldLabel>Products</FieldLabel>
        {kit.productFileIds.length > 1 && (
          <Typography level="body-xs" sx={{ color: studioColor('text-muted') }}>
            The first image is the product look. Click another to use it instead.
          </Typography>
        )}
        <Stack direction="row" spacing={1.5} flexWrap="wrap" useFlexGap alignItems="center">
          {kit.productFileIds.map((fileId, index) => (
            <LibraryThumb
              key={fileId}
              api={api}
              fileId={fileId}
              label={index === 0 ? 'Product look' : `Product image ${index + 1}`}
              size={56}
              selected={index === 0}
              onClick={() => patch({ productFileIds: withProductLook(kit.productFileIds, fileId) })}
              onRemove={() =>
                set(current => ({ ...current, productFileIds: current.productFileIds.filter(id => id !== fileId) }))
              }
              disabled={paused}
              testId={`production-brand-kit-product-${fileId}`}
            />
          ))}
          {kit.productFileIds.length < brandProductFilesMax && (
            <Button
              size="sm"
              variant="outlined"
              color="neutral"
              onClick={pickProducts}
              disabled={paused}
              data-testid="production-brand-kit-products-btn"
            >
              Add products
            </Button>
          )}
        </Stack>
      </Stack>

      <Stack spacing={0.5}>
        <FieldLabel>Characters</FieldLabel>
        {kit.characters.map(character => (
          <Stack
            key={character.id}
            direction="row"
            spacing={1}
            alignItems="center"
            data-testid={`production-brand-kit-character-${character.id}`}
          >
            <LibraryThumb
              api={api}
              fileId={character.fileId}
              label={character.name}
              size={40}
              testId={`production-brand-kit-character-thumb-${character.id}`}
            />
            <CharacterNameInput
              character={character}
              disabled={paused}
              onRename={name =>
                set(current => ({ ...current, characters: renameCharacter(current.characters, character.id, name) }))
              }
            />
            <IconButton
              size="sm"
              variant="plain"
              color="neutral"
              aria-label={`Remove ${character.name}`}
              disabled={paused}
              onClick={() =>
                set(current => ({ ...current, characters: removeCharacter(current.characters, character.id) }))
              }
              data-testid={`production-brand-kit-character-remove-btn-${character.id}`}
            >
              <CloseIcon />
            </IconButton>
          </Stack>
        ))}
        {kit.characters.length < brandCharactersMax && (
          <Button
            size="sm"
            variant="outlined"
            color="neutral"
            onClick={pickCharacters}
            disabled={paused}
            sx={{ alignSelf: 'flex-start' }}
            data-testid="production-brand-kit-characters-btn"
          >
            Add characters
          </Button>
        )}
      </Stack>

      <Stack spacing={0.5}>
        <FieldLabel>Colors</FieldLabel>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center">
          {kit.colors.map(color => (
            <Stack
              key={color}
              direction="row"
              alignItems="center"
              spacing={0.5}
              sx={{
                pl: 0.5,
                borderRadius: studioRadius('sm'),
                border: `1px solid ${studioColor('hairline')}`,
              }}
              data-testid={`production-brand-kit-color-${color.slice(1)}`}
            >
              <Box sx={{ width: 16, height: 16, borderRadius: studioRadius('sm'), bgcolor: color }} />
              <Typography level="body-xs" sx={{ color: studioColor('text') }}>
                {color}
              </Typography>
              <IconButton
                size="sm"
                variant="plain"
                color="neutral"
                aria-label={`Remove ${color}`}
                disabled={paused}
                onClick={() => set(current => ({ ...current, colors: current.colors.filter(c => c !== color) }))}
                data-testid={`production-brand-kit-color-remove-btn-${color.slice(1)}`}
              >
                <CloseIcon />
              </IconButton>
            </Stack>
          ))}
          {kit.colors.length < brandColorsMax && (
            <Stack direction="row" spacing={0.5} alignItems="center">
              <Box
                component="input"
                type="color"
                value={newColor}
                onChange={event => setNewColor(event.target.value)}
                aria-label="New brand color"
                disabled={paused}
                sx={{ width: 32, height: 28, p: 0, border: 0, bgcolor: 'transparent', cursor: 'pointer' }}
                data-testid="production-brand-kit-color-input"
              />
              <Button
                size="sm"
                variant="outlined"
                color="neutral"
                onClick={addColor}
                disabled={paused}
                data-testid="production-brand-kit-add-color-btn"
              >
                Add color
              </Button>
            </Stack>
          )}
        </Stack>
      </Stack>

      <Stack spacing={0.5}>
        <FieldLabel htmlFor="production-brand-kit-font">Font</FieldLabel>
        <Input
          size="sm"
          placeholder="Inter"
          value={kit.fontFamily ?? ''}
          disabled={paused}
          onChange={event => setFont(event.target.value)}
          slotProps={{
            input: {
              id: 'production-brand-kit-font',
              maxLength: 100,
              'data-testid': 'production-brand-kit-font-input',
            },
          }}
        />
      </Stack>
      {picker}
    </PlanningSection>
  );
}
