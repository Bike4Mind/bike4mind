import { IconButton, Tooltip } from '@mui/joy';
import AddCommentOutlinedIcon from '@mui/icons-material/AddCommentOutlined';

type Props = {
  onClick: () => void;
  disabled?: boolean;
};

/** Header action of the admin assistant panel: starts a fresh conversation. */
export function AdminAssistantNewConversationButton({ onClick, disabled = false }: Props) {
  return (
    <Tooltip title="New conversation" disableInteractive>
      <IconButton
        size="sm"
        variant="plain"
        color="neutral"
        onClick={onClick}
        disabled={disabled}
        aria-label="New conversation"
        data-testid="admin-assistant-new-conversation-btn"
      >
        <AddCommentOutlinedIcon sx={{ fontSize: 18 }} />
      </IconButton>
    </Tooltip>
  );
}
