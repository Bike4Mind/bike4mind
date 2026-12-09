import { FC } from 'react';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Typography from '@mui/joy/Typography';

interface SearchEmptyStateGateArgs {
  /** The normalized search term (see normalizeNotebookSearch). */
  searchTerm: string;
  filteredCount: number;
  isFetching: boolean;
}

/** A search is active, it left no turns, and no page is still loading. */
export const shouldShowSearchEmptyState = ({ searchTerm, filteredCount, isFetching }: SearchEmptyStateGateArgs) =>
  !!searchTerm && filteredCount === 0 && !isFetching;

interface NotebookSearchEmptyStateProps {
  term: string;
  onClear: () => void;
}

const NotebookSearchEmptyState: FC<NotebookSearchEmptyStateProps> = ({ term, onClear }) => (
  <Box
    data-testid="notebook-search-empty-state"
    role="status"
    sx={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1.5, py: 6, px: 2 }}
  >
    <Typography
      data-testid="notebook-search-empty-state-message"
      level="body-md"
      sx={{ color: 'text.secondary', textAlign: 'center', overflowWrap: 'anywhere' }}
    >
      No messages match &quot;{term}&quot;
    </Typography>
    <Button data-testid="notebook-search-clear-btn" variant="outlined" color="neutral" size="sm" onClick={onClear}>
      Clear search
    </Button>
  </Box>
);

export default NotebookSearchEmptyState;
