import { createContext, useContext, type MouseEvent, type ReactNode } from 'react';

export type StatusRoute =
  | { name: 'overview' }
  | { name: 'history' }
  | { name: 'incident'; id: string }
  | { name: 'product'; slug: string }
  | { name: 'not-found' };

export interface StatusNavigation {
  hrefFor(route: StatusRoute): string;
  /** Set where a click should navigate without a reload; modified clicks still follow the href. */
  onNavigate?(route: StatusRoute): void;
}

export const defaultHrefFor = (route: StatusRoute): string =>
  route.name === 'history'
    ? '/history'
    : route.name === 'incident'
      ? `/incidents/${route.id}`
      : route.name === 'product'
        ? `/products/${route.slug}`
        : '/';

export const NavigationContext = createContext<StatusNavigation>({ hrefFor: defaultHrefFor });

export function StatusLink({
  route,
  children,
  className,
}: {
  route: StatusRoute;
  children: ReactNode;
  className?: string;
}) {
  const { hrefFor, onNavigate } = useContext(NavigationContext);
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!onNavigate || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onNavigate(route);
  };
  return (
    <a className={className} href={hrefFor(route)} onClick={onClick}>
      {children}
    </a>
  );
}
