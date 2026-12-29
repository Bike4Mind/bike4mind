import { Button } from '@mui/joy';
import { useNavigate } from '@tanstack/react-router';

/** Opens Billing from the chat notice, which itself dismisses on click. */
export function UpgradeNoticeButton() {
  const navigate = useNavigate();
  return (
    <Button
      size="sm"
      color="warning"
      variant="solid"
      data-testid="chat-notice-upgrade-btn"
      onClick={event => {
        event.stopPropagation();
        void navigate({ to: '/billing' });
      }}
    >
      Upgrade
    </Button>
  );
}
