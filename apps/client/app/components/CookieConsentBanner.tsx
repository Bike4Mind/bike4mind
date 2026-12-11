'use client';

import { useCallback, useState, useEffect, useRef } from 'react';
import { create } from 'zustand';
import Box from '@mui/joy/Box';
import Button from '@mui/joy/Button';
import Typography from '@mui/joy/Typography';
import { APP_NAME } from '@client/config/general';
import { CONSENT_VENDORS, loadConsentVendors } from '@client/app/utils/consentVendors';
import { clearTrackingCookies } from '@client/app/utils/trackingCookies';
import { CONSENT_KEY, publishResolvedConsent, resolveConsent } from '@client/app/utils/consentRegion';
import { clearAttributionCookies, flushUtmCapture } from '@client/app/utils/utmCapture';
import { releaseVisitBeacon } from '@client/app/utils/visitBeacon';
import { beaconPage } from '@client/app/utils/pageBeacon';
import { useTutorialPicker } from '@client/app/components/tutorial/core/tutorialPickerStore';
import { reloadKeepingTemporaryChat } from '@client/app/utils/reloadKeepingTemporaryChat';
import { COOKIE_BANNER_HEIGHT_VAR } from '@client/app/utils/cookieBannerSpace';

type Consent = 'granted' | 'denied';

declare function gtag(...args: unknown[]): void;

/** Reopens the banner as a manage screen, so a decision can be changed after it was made. */
export const useCookieSettings = create<{ isOpen: boolean; open: () => void; close: () => void }>(set => ({
  isOpen: false,
  open: () => set({ isOpen: true }),
  close: () => set({ isOpen: false }),
}));

/**
 * Records the current page with GA's cookie, once, if the landing page_view went out
 * without one. The inline tag (utils/gaConsentBootstrap.ts) applies any decision it can read
 * before that page_view; when there was none to read - a first visit in the opt-in region, or
 * a visitor who had declined - the page was recorded cookieless, and without this the cookied
 * session a grant starts would begin on a later event, with no source: "(not set)".
 */
function recordPageOnGrant() {
  if (window.__b4mGaConsentDefault === 'granted') return;
  window.__b4mGaConsentDefault = 'granted';
  gtag('event', 'page_view');
}

/** Point the trackers at a consent state. Deliberately does not persist it as a DECISION, so
 * an auto-allow is re-derived each load rather than freezing the answer for someone who
 * travels. The cookie published below is not that: it caches the resolution this load reached
 * so the server can read it, is rewritten every load, and is cleared when the resolution goes
 * back to 'unset' - see publishResolvedConsent. */
function activateConsent(value: Consent) {
  // Before the trackers, so a handler that beats them still sees the right answer. The server
  // cannot read localStorage, and an OAuth signup is credited by a request, not by this page.
  // This is also what carries a later withdrawal (Cookie settings -> Decline) to the server.
  publishResolvedConsent(value);

  if (typeof gtag !== 'undefined') {
    gtag('consent', 'update', { analytics_storage: value });
    if (value === 'granted') recordPageOnGrant();
  }
  // The other vendors have no consent-mode equivalent: granted == load the scripts
  // (until then the pixels only queue in memory), denied == they never load.
  if (value === 'granted') {
    loadConsentVendors();
    // The campaign this visitor landed on, held unwritten since module load if they were
    // still being asked at the time. No-op once written, or when there was none.
    flushUtmCapture();
  } else {
    clearAttributionCookies();
    clearTrackingCookies();
  }
  // After the campaign flush or clear above, which decides the campaign this request carries.
  releaseVisitBeacon();
  // Then the page the visitor is on, unless the visit beacon just carried it: most often the login
  // a signed-out landing redirects to, or the landing itself when the visit beacon went out
  // without it (declined at load, or released on hide before this answer). Like
  // recordPageOnGrant, so the visit does not appear to end on a page they have left. A no-op
  // without a grant.
  beaconPage();
}

/** Record the visitor's own decision, and apply it. */
function applyConsent(value: Consent) {
  try {
    localStorage.setItem(CONSENT_KEY, value);
  } catch {
    // ignore storage errors
  }
  activateConsent(value);
}

function joinList(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0];
}

/** Names each configured third party by category, e.g. "advertising (Meta, Reddit)". */
function describeCookieKinds(): string {
  const namesByCategory = new Map<string, string[]>();
  for (const vendor of CONSENT_VENDORS) {
    if (!vendor.isConfigured()) continue;
    namesByCategory.set(vendor.category, [...(namesByCategory.get(vendor.category) ?? []), vendor.name]);
  }
  const kinds = [...namesByCategory].map(([category, names]) => `${category} (${names.join(', ')})`);
  // First-party, so it has no vendor to name.
  return joinList([...kinds, 'campaign attribution']);
}

/** A ref that keeps the bar's height in COOKIE_BANNER_HEIGHT_VAR while it is mounted, and clears it after. */
function usePublishedHeight() {
  const observerRef = useRef<ResizeObserver | null>(null);
  return useCallback((node: HTMLElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    const rootStyle = document.documentElement.style;
    if (!node) {
      rootStyle.removeProperty(COOKIE_BANNER_HEIGHT_VAR);
      return;
    }
    const publish = () => rootStyle.setProperty(COOKIE_BANNER_HEIGHT_VAR, `${node.offsetHeight}px`);
    publish();
    if (typeof ResizeObserver === 'undefined') return;
    observerRef.current = new ResizeObserver(publish);
    observerRef.current.observe(node);
  }, []);
}

export function CookieConsentBanner() {
  const [asking, setAsking] = useState(false);
  const settingsOpen = useCookieSettings(s => s.isOpen);
  const closeSettings = useCookieSettings(s => s.close);
  // The unprompted ask waits out a tutorial walk, whose steps point at the composer this bar covers. Consent stays
  // unset meanwhile, which tracks nothing; a reopen from settings still shows at once.
  const walkOnScreen = useTutorialPicker(s => s.walkOnScreen);
  const firstActionRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const bannerRef = usePublishedHeight();

  useEffect(() => {
    const consent = resolveConsent();
    if (consent === 'unset') {
      // No decision anywhere: withdraw any cookie a previous load published, so a visitor who
      // carried an auto-allow into the opt-in region is suppressed server-side while they are
      // being asked here, rather than attributed off a resolution that no longer holds.
      publishResolvedConsent('unset');
      setAsking(true);
      return;
    }
    activateConsent(consent);
  }, []);

  // Both triggers sit after the banner in the tab order, so opening it on purpose moves focus
  // into it and closing it hands focus back. Keyed on the request, not the mount, so the
  // unprompted first-run ask never takes focus.
  useEffect(() => {
    if (settingsOpen) {
      // From the profile menu this is body: the menu has already unmounted its row.
      returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      firstActionRef.current?.focus();
      return;
    }
    const trigger = returnFocusRef.current;
    returnFocusRef.current = null;
    // Only when focus went down with the banner's buttons; never pull it off something else.
    if (trigger && document.activeElement === document.body) trigger.focus();
  }, [settingsOpen]);

  if ((!asking || walkOnScreen) && !settingsOpen) return null;

  // With nothing in force yet there is nothing to manage, so a reopen shows the first-run ask.
  const current = resolveConsent();
  const managing = settingsOpen && current !== 'unset';
  const cookieKinds = describeCookieKinds();

  const choose = (value: Consent) => {
    applyConsent(value);
    setAsking(false);
    closeSettings();
    // An injected pixel script cannot be unloaded, so a withdrawal only takes effect this
    // session through a reload. gtag honors it live; the ads pixels would keep running.
    if (current === 'granted' && value === 'denied') reloadKeepingTemporaryChat();
  };

  return (
    // A region, not a dialog: a dialog would also need a focus trap.
    <Box
      ref={bannerRef}
      data-testid="cookie-consent-banner"
      role="region"
      aria-label="Cookie settings"
      sx={{
        position: 'fixed',
        bottom: 0,
        left: 0,
        right: 0,
        // Just under the modal layer: an open dialog covers the bar instead of the bar covering the
        // dialog's bottom actions (a pay button on a phone). The bar is back once the dialog closes.
        zIndex: theme => theme.zIndex.modal - 1,
        p: 2,
        bgcolor: 'background.surface',
        borderTop: '1px solid',
        borderColor: 'divider',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 2,
        flexWrap: 'wrap',
      }}
    >
      <Box sx={{ flex: 1, minWidth: 200, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
        <Typography level="title-sm" textColor="text.primary">
          {managing ? 'Cookie settings' : 'Cookies'}
        </Typography>
        {/* text.tertiary clears WCAG AA on this surface: about 5.1:1 light and 7.5:1 dark. */}
        <Typography level="body-sm" textColor="text.tertiary" sx={{ fontSize: '13px' }}>
          {managing ? (
            <>
              You are currently {current === 'granted' ? 'allowing' : 'declining'} {cookieKinds} cookies.
              {current === 'granted' && ' Declining reloads the page so the change takes effect right away.'}
            </>
          ) : (
            <>
              {/* brand externalized */}
              We use cookies to understand how you use {APP_NAME || 'this app'} and to improve your experience. By
              clicking &ldquo;Accept&rdquo;, you consent to our use of {cookieKinds} cookies.
            </>
          )}
        </Typography>
      </Box>
      <Box sx={{ display: 'flex', gap: 1, flexShrink: 0 }}>
        {/* Focus lands where a stray Enter does least: Close when managing, Decline on the first-run ask. */}
        {managing && (
          <Button
            variant="outlined"
            color="neutral"
            size="sm"
            onClick={closeSettings}
            ref={firstActionRef}
            data-testid="cookie-consent-close-btn"
          >
            Close
          </Button>
        )}
        <Button
          variant="outlined"
          color="neutral"
          size="sm"
          onClick={() => choose('denied')}
          ref={managing ? undefined : firstActionRef}
          data-testid="cookie-consent-decline-btn"
        >
          Decline
        </Button>
        <Button
          variant="solid"
          color="primary"
          size="sm"
          onClick={() => choose('granted')}
          data-testid="cookie-consent-accept-btn"
        >
          Accept
        </Button>
      </Box>
    </Box>
  );
}
