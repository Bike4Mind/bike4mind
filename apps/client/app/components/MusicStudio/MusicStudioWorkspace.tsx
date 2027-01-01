import StudioModelsGate from '@client/app/components/Studio/StudioModelsGate';
import { useCreateMusicGeneration, useMusicModels } from '@client/app/hooks/data/musicGenerations';
import MusicStudioForm from './MusicStudioForm';

const MusicStudioWorkspace = ({ testId, createV2 = false }: { testId: string; createV2?: boolean }) => {
  const models = useMusicModels();
  const create = useCreateMusicGeneration();

  return (
    <StudioModelsGate testId={testId} noun="music" models={models}>
      {(usable, modelsUpdating) => (
        <MusicStudioForm
          models={usable}
          modelsUpdating={modelsUpdating}
          isSubmitting={create.isPending}
          onSubmit={body => create.mutate(body)}
          createV2={createV2}
        />
      )}
    </StudioModelsGate>
  );
};

export default MusicStudioWorkspace;
