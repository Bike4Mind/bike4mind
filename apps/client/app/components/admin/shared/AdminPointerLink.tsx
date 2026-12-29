import type { MouseEvent, ReactNode } from 'react';
import { Link } from '@mui/joy';

/**
 * The link in an "... are edited in <page>." pointer. A real anchor with an `href`, not a Joy Link rendered as a
 * `<button>`: a button inside the sentence is lifted out of the text when the page is read as text or by a screen
 * reader, which left the sentence as "... are edited in ." with no link name. A plain click navigates in-app
 * through `onNavigate`; a modified click (new tab, new window) follows the href.
 */
export function AdminPointerLink({
  href,
  onNavigate,
  children,
  'data-testid': testId,
}: {
  href: string;
  onNavigate: () => void;
  children: ReactNode;
  'data-testid'?: string;
}) {
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate();
  };
  return (
    <Link href={href} onClick={onClick} data-testid={testId}>
      {children}
    </Link>
  );
}

/** `/admin` with the given search params' scalar values, the shape every admin deep link takes. */
export function adminHref(search: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(search)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      params.set(key, String(value));
    }
  }
  return `/admin?${params.toString()}`;
}
