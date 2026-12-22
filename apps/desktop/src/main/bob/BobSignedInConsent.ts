import { signedInSiteOf, signedInSiteRule } from '@shared/signedInSite';
import type { PermissionRuleSet } from '../chat/permissions/rules';

export type BobConsentAnswer = 'once' | 'always' | 'cancel';

export interface BobConsentPrompt {
  /** The agent browser's approval key for this site (chat/tools/browserTools.ts readAsYouApproval). */
  key: string;
  host: string;
  message: string;
  detail: string;
}

export type BobAskConsent = (prompt: BobConsentPrompt) => Promise<BobConsentAnswer>;

export interface BobSignedInConsentDeps {
  /** The user-wide rules, or null before they load. */
  rules: () => Promise<PermissionRuleSet | null>;
  /** Saves user-wide allow rules, as the approval card's "Always allow" does. */
  remember: (rules: string[]) => Promise<void>;
}

// A BrowserSite rule lists every browser tool; navigate is the one a read is.
const SIGNED_IN_TOOL = 'browser_navigate';

/** The typed address as the server reads it (no scheme means https), or null when it is not one. */
export function bobSignedInUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  try {
    const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    // Must stay in step with landingUrlOf (BobSignedInCapture.ts), so nothing is consented that the capture refuses.
    if (url.port || url.username || url.password || !url.hostname.includes('.')) return null;
    return /^\d+(\.\d+){3}$/.test(url.hostname) ? null : url;
  } catch {
    return null;
  }
}

export function bobConsentPrompt(url: URL): BobConsentPrompt {
  return {
    key: `browser-open-as-you:${url.origin}`,
    host: url.hostname,
    message: `Read ${url.hostname} signed in as you?`,
    detail:
      `Bob opens ${url.origin} off screen with your imported sign-in, then uploads the pages' content and ` +
      'screenshots so its readers can read them. Your cookies never leave this computer.',
  };
}

/**
 * The per-site consent the agent browser asks before acting on a signed-in page, asked outside a chat.
 * The "Always allow" a chat saves for a site (a BrowserSite rule) skips the card here too, and the card's
 * own "Always allow" saves that same rule; a deny rule for the site refuses without asking.
 */
export class BobSignedInConsent {
  constructor(private readonly deps: BobSignedInConsentDeps) {}

  async allowed(url: URL, ask: BobAskConsent | undefined): Promise<boolean> {
    const rules = await this.deps.rules().catch(() => null);
    const verdict = rules?.evaluate({ tool: SIGNED_IN_TOOL, host: url.hostname });
    if (verdict?.decision === 'deny') return false;
    if (verdict?.decision === 'allow' && signedInSiteOf(verdict.rule.text) !== null) return true;
    if (!ask) return false;
    const answer = await ask(bobConsentPrompt(url));
    if (answer === 'always') await this.deps.remember([signedInSiteRule(url.hostname)]).catch(() => undefined);
    return answer !== 'cancel';
  }
}
