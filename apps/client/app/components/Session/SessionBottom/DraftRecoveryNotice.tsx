import { Alert, Button } from '@mui/joy';
import { useChatInput } from '@client/app/hooks/useChatInput';
import { getSignedInUserId } from '@client/app/utils/identityScopedStorage';

export default function DraftRecoveryNotice() {
  const error = useChatInput(state => state.draftRecoveryError);
  if (!error) return null;
  return (
    <Alert
      color="warning"
      role="alert"
      endDecorator={
        <Button
          variant="plain"
          color="warning"
          onClick={() => {
            const userId = getSignedInUserId();
            if (userId) useChatInput.getState().claimDrafts(userId);
          }}
        >
          Retry draft recovery
        </Button>
      }
    >
      {error}
    </Alert>
  );
}
