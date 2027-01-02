import { describe, expect, it, vi } from 'vitest';
import { PermissionRuleSet, compileRule, parseRule, type CompiledRule } from '../chat/permissions/rules';
import { BobSignedInConsent, bobConsentPrompt, type BobConsentAnswer } from './BobSignedInConsent';

const SOURCE = { id: 'desktop-user', label: 'Desktop rules' };
const URL_ = new URL('https://mail.example.com/inbox');

function rules(lists: { allow?: string[]; deny?: string[]; ask?: string[] }): PermissionRuleSet {
  const compiled: CompiledRule[] = [];
  for (const list of ['allow', 'ask', 'deny'] as const) {
    for (const text of lists[list] ?? []) {
      const parsed = parseRule(text, { native: true, list });
      if (!parsed.ok) throw new Error(parsed.reason);
      const rule = compileRule(parsed.rule, list, SOURCE, { home: '/home', root: '/p', cwd: '/p' });
      if (rule) compiled.push(rule);
    }
  }
  return new PermissionRuleSet(compiled);
}

function consentWith(set: PermissionRuleSet | null | Error) {
  const remember = vi.fn(async () => undefined);
  const consent = new BobSignedInConsent({
    rules: async () => {
      if (set instanceof Error) throw set;
      return set;
    },
    remember,
  });
  return { consent, remember };
}

const answering = (answer: BobConsentAnswer) => vi.fn(async () => answer);

describe('BobSignedInConsent', () => {
  it('says cookies stay on the computer and what always allowing grants', () => {
    const prompt = bobConsentPrompt(URL_);
    expect(prompt.message).toBe('Read mail.example.com signed in as you?');
    expect(prompt.detail).toContain('content and screenshots');
    expect(prompt.detail).toContain('cookies never leave this computer');
    expect(prompt.detail).toContain('agent browser open and act on mail.example.com');
    expect(prompt.detail).toContain('in every chat');
  });

  it('skips the card for a site the user always allowed', async () => {
    const ask = answering('cancel');
    const { consent } = consentWith(rules({ allow: ['BrowserSite(domain:mail.example.com)'] }));
    expect(await consent.allowed(URL_, ask)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuses a denied site without asking', async () => {
    const ask = answering('once');
    const { consent } = consentWith(
      rules({ allow: ['BrowserSite(domain:mail.example.com)'], deny: ['BrowserSite(domain:mail.example.com)'] })
    );
    expect(await consent.allowed(URL_, ask)).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuses when the www or bare twin of the site is denied', async () => {
    const cases: [URL, string][] = [
      [new URL('https://example.com/'), 'BrowserSite(domain:www.example.com)'],
      [new URL('https://www.example.com/'), 'BrowserSite(domain:example.com)'],
    ];
    for (const [url, deny] of cases) {
      const ask = answering('once');
      const { consent } = consentWith(rules({ deny: [deny] }));
      expect(await consent.allowed(url, ask)).toBe(false);
      expect(ask).not.toHaveBeenCalled();
    }
  });

  it('still asks under a wildcard allow or a rule for another site', async () => {
    for (const allow of ['BrowserSite(domain:*.example.com)', 'BrowserSite(domain:other.example.com)']) {
      const ask = answering('once');
      const { consent } = consentWith(rules({ allow: [allow] }));
      expect(await consent.allowed(URL_, ask)).toBe(true);
      expect(ask).toHaveBeenCalledOnce();
    }
  });

  it('allows once without saving, saves the site rule on always, and refuses on cancel', async () => {
    const once = consentWith(rules({}));
    expect(await once.consent.allowed(URL_, answering('once'))).toBe(true);
    expect(once.remember).not.toHaveBeenCalled();

    const always = consentWith(rules({}));
    expect(await always.consent.allowed(URL_, answering('always'))).toBe(true);
    expect(always.remember).toHaveBeenCalledWith(['BrowserSite(domain:mail.example.com)']);

    const cancel = consentWith(rules({}));
    expect(await cancel.consent.allowed(URL_, answering('cancel'))).toBe(false);
    expect(cancel.remember).not.toHaveBeenCalled();
  });

  it('reports unreadable rules without asking, and refuses with nobody to ask', async () => {
    const ask = answering('once');
    await expect(consentWith(new Error('disk')).consent.allowed(URL_, ask)).rejects.toThrow('disk');
    expect(ask).not.toHaveBeenCalled();
    expect(await consentWith(null).consent.allowed(URL_, undefined)).toBe(false);
  });
});
