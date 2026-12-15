import { FC } from 'react';
import { Link } from '@mui/joy';
import { createLink } from '@tanstack/react-router';
import type { QaStatusSearch } from '@client/app/hooks/data/qaStatus';

const RouterJoyLink = createLink(Link);

/** Back to `/admin/qa` with the filters the detail page was opened from; none on a direct visit. */
const BackToStatusLink: FC<{ search: QaStatusSearch }> = ({ search }) => (
  <RouterJoyLink to="/admin/qa" search={search} level="body-sm" data-testid="qa-back-to-status-link">
    Back to status
  </RouterJoyLink>
);

export default BackToStatusLink;
