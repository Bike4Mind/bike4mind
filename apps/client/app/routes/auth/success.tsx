import { useEffect, useRef } from 'react';
import { useNavigate, useRouter, useSearch } from '@tanstack/react-router';
import { CircularProgress, Container, Typography, Box } from '@mui/joy';
import { useUser } from '@client/app/contexts/UserContext';
import { useAccessToken } from '@client/app/hooks/useAccessToken';
import { resetRefreshCoordinator } from '@client/app/utils/refreshCoordinator';
import { resetSessionBootstrap } from '@client/app/utils/sessionBootstrap';
import { parseAuthParams } from '@client/app/utils/authParams';
import { applyRedirect, resolveSignInRedirect } from '@client/app/utils/authRedirect';
import { trackSignupConversion } from '@client/app/utils/signupConversion';
import { markFirstSignupSession } from '@client/app/utils/firstSignupSession';
import { usePublicConfig } from '@client/app/hooks/data/settings';
import { useMfaChallenge } from '@client/app/hooks/useMfaChallenge';
import MFAModal from '@client/app/components/common/MFAModal';

const AuthSuccessPage = () => {
  const navigate = useNavigate();
  const router = useRouter();
  const search = useSearch({ strict: false });
  const { currentUser, setCurrentUser } = useUser();
  const { setVerifiedSession } = useAccessToken();
  const hasProcessed = useRef(false);
  const { data: publicConfig } = usePublicConfig();
  const redirectTo = (search as { redirectTo?: string }).redirectTo;
  // Set when an SSO signup arrives still owing a second factor: the conversion fires once
  // the session exists, as it does for a direct sign-in.
  const pendingFirstSignupSession = useRef(false);
  const pendingSignupMethod = useRef<string | null>(null);
  const mfaChallenge = useMfaChallenge({
    allowRememberDevice: publicConfig?.allowTrustedDevices ?? false,
    onComplete: ({ user }) => {
      if (pendingFirstSignupSession.current) markFirstSignupSession(user.id);
      setCurrentUser(user);
      if (pendingSignupMethod.current) trackSignupConversion(pendingSignupMethod.current);
      applyRedirect(router.history, resolveSignInRedirect(redirectTo, user.firstLandingPath));
    },
    onCancel: mode => {
      // A handoff that lands while this browser still believes it holds a session (the challenge
      // left it intact): /login would clear its caches and reset the model choice, so send the user
      // back where they were and let the destination's bootstrap settle whether the session is
      // real. Otherwise the sign-in never completed and /login is where it resumes.
      if (useAccessToken.getState().hasSession) {
        applyRedirect(router.history, redirectTo);
        return;
      }
      navigate({
        to: '/login',
        search: { error: mode === 'setup' ? 'mfa_setup_required' : 'mfa_required', ...(redirectTo && { redirectTo }) },
      });
    },
  });

  useEffect(() => {
    // Guard against Strict Mode double-invoke and React 18 Concurrent Mode
    // re-renders: hasProcessed ensures auth setup fires exactly once per mount.
    if (hasProcessed.current) return;
    hasProcessed.current = true;

    const handleAuthSuccess = async () => {
      const { token, error, userId, isNewUser, firstSignupSession, signupMethod, mfa } = parseAuthParams(
        search as Record<string, unknown>
      );

      if (error) {
        console.error('Authentication error:', error);
        navigate({ to: '/login', search: { error: error as string } });
        return;
      }

      if (mfa && userId) {
        // Same identity rule as the token path below: a handoff for a different user never
        // replaces the signed-in one. A same-user handoff proceeds; the challenge mints a fresh
        // session.
        if (currentUser?.id && currentUser.id !== userId) {
          console.warn('[auth/success] Ignoring MFA handoff for a different user than the active session');
          applyRedirect(router.history, redirectTo);
          return;
        }
        pendingFirstSignupSession.current = !!(firstSignupSession || isNewUser);
        if (isNewUser) pendingSignupMethod.current = signupMethod || 'oauth';
        await mfaChallenge.begin({
          userId,
          mfaToken: mfa.token,
          mode: mfa.mode,
          passkeyAvailable: mfa.passkeyAvailable,
        });
        return;
      }

      if (token && userId) {
        // Refuse to silently replace a signed-in session with a DIFFERENT user
        // from a URL token: navigating an already-authenticated browser to
        // /auth/success#token=<other account> must not switch identity. A fresh
        // login (no currentUser) or a re-login as the same user proceeds normally.
        if (currentUser?.id && currentUser.id !== userId) {
          console.warn('[auth/success] Ignoring URL token for a different user than the active session');
          applyRedirect(router.history, redirectTo);
          return;
        }

        try {
          // Set the access token - reset any stale refresh promise first. The matching refresh
          // token never reaches the client: the SSO callback set it as an HttpOnly cookie, which
          // is also why it is no longer in this page's URL fragment.
          resetRefreshCoordinator();
          resetSessionBootstrap();
          setVerifiedSession(token as string);

          const response = await fetch(`/api/users/${userId}`, {
            headers: {
              Authorization: `Bearer ${token}`,
            },
          });

          if (response.ok) {
            const userData = await response.json();
            if (firstSignupSession || isNewUser) markFirstSignupSession(userId);
            setCurrentUser(userData);

            // Fire the signup ad conversion for brand-new OAuth accounts.
            // Exactly once: the hash carrying isNewUser was cleared by
            // parseAuthParams, and hasProcessed guards this effect - a reload
            // or re-render can't re-fire it.
            if (isNewUser) {
              trackSignupConversion(signupMethod || 'oauth');
            }

            // Redirect to the originally requested page or dashboard. The
            // social/SSO callback round-trips `redirectTo` through the IdP
            // state/RelayState param and re-attaches it to this route's query
            // (validated here by applyRedirect -> sanitizeRedirectTo, the same
            // chokepoint the email flow uses).
            //
            // Go through router history (not navigate({ to })) so an embedded
            // query string survives - e.g. the OAuth authorize URL
            // `/oauth/authorize?client_id=...&redirect_uri=...`, which navigate({ to })
            // would URL-encode into the path and break.
            applyRedirect(router.history, redirectTo);
          } else {
            throw new Error(`Failed to fetch user data: ${response.statusText}`);
          }
        } catch (error) {
          console.error('Error setting up authentication:', error);
          navigate({ to: '/login', search: { error: 'auth_setup_failed' } });
        }
      } else {
        // No tokens in the URL. React 18 Concurrent Mode briefly re-renders the
        // outgoing route component during a navigation transition, creating a fresh
        // component instance after the hash has already been cleared by the first
        // mount. If the access token is already in the store, auth completed
        // successfully - redirect to the destination instead of showing an error.
        // A user who already holds an in-memory access token and reaches this page
        // with no hash/error is also redirected rather than shown missing_tokens:
        // they hold a valid session, so forwarding them is the correct outcome.
        const { accessToken } = useAccessToken.getState();
        if (accessToken) {
          applyRedirect(router.history, redirectTo);
        } else {
          navigate({ to: '/login', search: { error: 'missing_tokens' } });
        }
      }
    };

    handleAuthSuccess();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navigate, setCurrentUser, setVerifiedSession]);

  return (
    <Container
      maxWidth="sm"
      sx={{
        display: 'flex',
        flexDirection: 'column',
        minHeight: '100vh',
        justifyContent: 'center',
        alignItems: 'center',
      }}
    >
      <Box sx={{ textAlign: 'center' }}>
        <CircularProgress size="lg" sx={{ mb: 2 }} />
        <Typography level="h4" sx={{ mb: 1 }}>
          Completing sign in...
        </Typography>
        <Typography level="body-sm" color="neutral">
          Please wait while we set up your session.
        </Typography>
      </Box>
      <MFAModal {...mfaChallenge.modalProps} />
    </Container>
  );
};

export default AuthSuccessPage;
