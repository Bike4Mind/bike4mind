import { Alert, Typography } from '@mui/joy';
import HourglassEmptyRoundedIcon from '@mui/icons-material/HourglassEmptyRounded';

type AdminAiBudgetNoticeProps = {
  /** Server-authored: which admin AI budget limit refused the turn and when it resets (chatPayer.ts). */
  message: string;
};

/**
 * Shown by ReplyContainer when a quest's `errorCode === 'admin_ai_budget_exhausted'`: a platform-paid
 * admin assistant turn hit an admin AI budget limit. No credit offer: the admin's own credits were never
 * going to be charged, so buying more would not help.
 */
export const AdminAiBudgetNotice = ({ message }: AdminAiBudgetNoticeProps) => (
  <Alert
    data-testid="admin-ai-budget-notice"
    variant="soft"
    color="neutral"
    startDecorator={<HourglassEmptyRoundedIcon />}
    sx={{ alignItems: 'center', gap: 1.5, p: '16px' }}
  >
    <Typography level="body-sm" textColor="text.secondary" data-testid="admin-ai-budget-message">
      {message}
    </Typography>
  </Alert>
);
