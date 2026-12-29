import React, { createContext, useContext, useEffect, useMemo } from 'react';
import { createLink, useRouter, useRouterState } from '@tanstack/react-router';
import { Button, type ButtonProps } from '@mui/joy';
import { usePublicConfig } from '@client/app/hooks/data/settings';
import { buildRedirectTo } from '@client/app/utils/authRedirect';
import { countExplorePublicEvent } from '@client/app/utils/explorePublicBeacon';
import { followedLinkHandlers } from './followedLinkHandlers';

/** What Explore needs to know about a visitor with no session. */
export type ExploreVisitor = {
  /** Whether this server lets anyone register. `unknown` until its config arrives. */
  signUp: 'unknown' | 'open' | 'closed';
  /** The current Explore URL, so signing in comes back to the same tab, filters and search. */
  redirectTo: string | undefined;
};

const ExploreVisitorContext = createContext<ExploreVisitor | null>(null);

/** The signed-out visitor, or null in the signed-in app. Null means the usual signed-in requests are allowed. */
export const useExploreVisitor = () => useContext(ExploreVisitorContext);

export function ExploreVisitorProvider({ children }: { children: React.ReactNode }) {
  const { data: config, isPending } = usePublicConfig();
  const redirectTo = useRouterState({
    select: state => buildRedirectTo(state.location.pathname, state.location.searchStr),
  });
  const signUp = isPending ? 'unknown' : config?.allowOpenRegistration ? 'open' : 'closed';
  const visitor = useMemo<ExploreVisitor>(() => ({ signUp, redirectTo }), [signUp, redirectTo]);
  return <ExploreVisitorContext.Provider value={visitor}>{children}</ExploreVisitorContext.Provider>;
}

// component="a": Joy draws a <button> otherwise, which cannot be opened in a new tab.
const LinkButton = createLink((props: Omit<ButtonProps<'a'>, 'component'>) => <Button component="a" {...props} />);

type AuthButtonProps = Pick<ButtonProps, 'variant' | 'color' | 'size' | 'sx'> & { testId: string };

const redirectSearch = (visitor: ExploreVisitor | null) =>
  visitor?.redirectTo ? { redirectTo: visitor.redirectTo } : undefined;

/** The primary button wherever registration is closed; otherwise "Sign up" is, and this takes `variant`. */
export function ExploreSignInButton({ testId, variant, color, size, sx }: AuthButtonProps) {
  const visitor = useExploreVisitor();
  const isPrimary = visitor?.signUp === 'closed';
  return (
    <LinkButton
      to="/login"
      search={redirectSearch(visitor)}
      variant={isPrimary ? 'solid' : variant}
      color={isPrimary ? 'primary' : color}
      size={size}
      sx={sx}
      data-testid={testId}
    >
      Sign in
    </LinkButton>
  );
}

/**
 * Drawn only where anyone can register, as on the login page. The one Sign up control in Explore, so it
 * counts the clicks.
 */
export function ExploreSignUpButton({ testId, variant, color, size, sx }: AuthButtonProps) {
  const visitor = useExploreVisitor();
  if (visitor?.signUp !== 'open') return null;
  return (
    <LinkButton
      to="/register"
      search={redirectSearch(visitor)}
      variant={variant}
      color={color}
      size={size}
      sx={sx}
      data-testid={testId}
      {...followedLinkHandlers(() => countExplorePublicEvent('signup_click'))}
    >
      Sign up
    </LinkButton>
  );
}

/** Sends a signed-out visitor to sign in, for a server whose Explore is not open to them. */
export function ExploreSignInRedirect() {
  const router = useRouter();
  useEffect(() => {
    const { pathname, searchStr } = router.state.location;
    // Already leaving: the location is /login, which would drop the way back.
    if (pathname === '/login') return;
    void router.navigate({
      to: '/login',
      search: { redirectTo: buildRedirectTo(pathname, searchStr) },
      replace: true,
    });
  }, [router]);
  return null;
}
