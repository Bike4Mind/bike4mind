import { useState, type ReactNode } from 'react';
import { CircularProgress, Typography } from '@mui/joy';
import type { NonEmptyList } from './useCapabilityFormState';

type StudioModelsGateProps<TModel> = {
  // `<testId>-loading`, `-error` and `-empty`.
  testId: string;
  // Lower case, as it reads mid-sentence: "video", "music".
  noun: string;
  // What the gate loads, as it reads in the error: "models" by default, "providers" for speech and sound effects.
  itemsLabel?: string;
  models: { isPending: boolean; data: TModel[] | undefined };
  // `modelsUpdating`: the list belongs to the previously selected account, so the form must not submit against it.
  children: (models: NonEmptyList<TModel>, modelsUpdating: boolean) => ReactNode;
};

const isNonEmpty = <TModel,>(models: readonly TModel[]): models is NonEmptyList<TModel> => models.length > 0;

/**
 * Renders a modality's form only once it has at least one usable model, and says why when it does not. An account
 * switch loads another list; the form stays on the last one meanwhile, because unmounting it would drop its values.
 */
const StudioModelsGate = <TModel,>({
  testId,
  noun,
  itemsLabel = 'models',
  models,
  children,
}: StudioModelsGateProps<TModel>) => {
  const [settled, setSettled] = useState(models.data);
  if (!models.isPending && models.data !== settled) setSettled(models.data);

  if (models.isPending && settled && isNonEmpty(settled)) return children(settled, true);
  if (models.isPending) return <CircularProgress size="sm" data-testid={`${testId}-loading`} />;
  // A failed background refetch keeps the last data, so the form stays usable.
  if (!models.data) {
    return (
      <Typography level="body-sm" color="danger" data-testid={`${testId}-error`}>
        Could not load the {noun} {itemsLabel}. Refresh to try again.
      </Typography>
    );
  }
  if (!isNonEmpty(models.data)) {
    return (
      <Typography level="body-sm" data-testid={`${testId}-empty`}>
        {noun.charAt(0).toUpperCase() + noun.slice(1)} generation is not available for your account yet.
      </Typography>
    );
  }
  return children(models.data, false);
};

export default StudioModelsGate;
