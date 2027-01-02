import React, { useEffect, useState } from 'react';
import { Box, Button, FormControl, FormLabel, Input, Stack, Textarea } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';
import { SPACE_DESCRIPTION_MAX, SPACE_NAME_MAX } from '@bike4mind/common';
import { ActionDialog } from '@client/app/components/admin/shared';
import { useDeleteSpace, useUpdateSpace, type SpaceDetail } from '@client/app/hooks/data/spaces';

const SpaceSettingsTab: React.FC<{ space: SpaceDetail }> = ({ space }) => {
  const navigate = useNavigate();
  const update = useUpdateSpace(space.id);
  const remove = useDeleteSpace(space.id);
  const [name, setName] = useState(space.name);
  const [description, setDescription] = useState(space.description ?? '');
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const isOwner = space.viewerRole === 'owner';
  const dirty = name.trim() !== space.name || description.trim() !== (space.description ?? '');

  useEffect(() => {
    setName(space.name);
    setDescription(space.description ?? '');
  }, [space.name, space.description]);

  const handleDelete = async () => {
    await remove.mutateAsync();
    setConfirmingDelete(false);
    void navigate({ to: '/spaces' });
  };

  return (
    <Stack spacing={2} data-testid="space-settings-tab" sx={{ maxWidth: 520 }}>
      <FormControl>
        <FormLabel>Name</FormLabel>
        <Input
          value={name}
          onChange={e => setName(e.target.value)}
          slotProps={{ input: { maxLength: SPACE_NAME_MAX, 'data-testid': 'space-settings-name-input' } }}
        />
      </FormControl>
      <FormControl>
        <FormLabel>Description</FormLabel>
        <Textarea
          minRows={2}
          value={description}
          onChange={e => setDescription(e.target.value)}
          slotProps={{
            textarea: { maxLength: SPACE_DESCRIPTION_MAX, 'data-testid': 'space-settings-description-input' },
          }}
        />
      </FormControl>
      <Box>
        <Button
          disabled={!dirty || !name.trim()}
          loading={update.isPending}
          onClick={() => update.mutate({ name: name.trim(), description: description.trim() || null })}
          data-testid="space-settings-save-btn"
        >
          Save
        </Button>
      </Box>
      {isOwner && (
        <Box>
          <Button
            color="danger"
            variant="outlined"
            onClick={() => setConfirmingDelete(true)}
            data-testid="space-delete-btn"
          >
            Delete space
          </Button>
        </Box>
      )}
      <ActionDialog
        open={confirmingDelete}
        onClose={() => setConfirmingDelete(false)}
        title="Delete space"
        description="This removes the space for every member. They lose anything shared with this space, including notebooks, agents and data lakes. It cannot be undone."
        reasonPresets={[]}
        reasonRequired={false}
        confirmLabel="Delete space"
        tone="danger"
        typedConfirm={{ expected: space.name, noun: 'space name' }}
        pending={remove.isPending}
        onConfirm={handleDelete}
        data-testid="space-delete-dialog"
      />
    </Stack>
  );
};

export default SpaceSettingsTab;
