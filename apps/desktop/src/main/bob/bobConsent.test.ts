// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONSENT_CONTROLS, chooseConsentControl, dismissConsent, type ConsentControl } from './bobConsent';

const inPage = <T>(script: string): T => (0, eval)(script) as T;

const control = (label: string, extra: Partial<ConsentControl> = {}): ConsentControl => ({
  ref: label,
  label,
  submits: false,
  link: false,
  ...extra,
});

describe('CONSENT_CONTROLS', () => {
  beforeEach(() => {
    inPage(`
      document.body.innerHTML =
        '<nav><button>Menu</button></nav>' +
        '<div role="dialog" id="cookie-banner"><p>We use cookies.</p>' +
        '<button>Accept all</button><button>Reject all</button><a href="/privacy">Privacy policy</a>' +
        '<a href="#">Manage</a></div>' +
        '<div role="dialog"><p>Sign up for our newsletter</p><button>Subscribe</button></div>' +
        '<div id="cookie-hidden" role="dialog" hidden><p>Cookies</p><button>Hidden accept</button></div>' +
        '<form><div role="dialog" class="consent-modal"><p>Cookie consent</p><button type="submit">Confirm</button></div></form>';
    `);
  });

  it('lists the controls of visible cookie or consent overlays only, with refs and kinds', () => {
    const controls = inPage<ConsentControl[]>(CONSENT_CONTROLS);

    expect(controls.map(c => c.label)).toEqual(['Accept all', 'Reject all', 'Privacy policy', 'Manage', 'Confirm']);
    expect(controls.find(c => c.label === 'Privacy policy')?.link).toBe(true);
    expect(controls.find(c => c.label === 'Manage')?.link).toBe(false);
    expect(controls.find(c => c.label === 'Confirm')?.submits).toBe(true);
    const reject = controls.find(c => c.label === 'Reject all');
    expect(inPage<string>(`document.querySelector('[data-b4m-ref="${reject?.ref}"]').textContent`)).toBe('Reject all');
  });

  it('continues after refs already on the page', () => {
    inPage(`document.querySelector('nav button').setAttribute('data-b4m-ref', '7')`);
    const refs = inPage<ConsentControl[]>(CONSENT_CONTROLS).map(c => Number(c.ref));

    expect(Math.min(...refs)).toBe(8);
  });

  it('lists a banner whose id names cookies even when its text does not', () => {
    inPage(
      `document.body.innerHTML = '<div role="dialog" id="cookie-notice"><p>We value your privacy</p><button>Reject</button></div>'`
    );

    expect(inPage<ConsentControl[]>(CONSENT_CONTROLS).map(c => c.label)).toEqual(['Reject']);
  });

  it('lists a banner named for consent whose copy never says cookie', () => {
    inPage(
      `document.body.innerHTML = '<div role="dialog" id="consent-banner"><p>We and our partners use tracking technologies.</p><button>Accept all</button><button>Reject all</button></div>'`
    );

    expect(inPage<ConsentControl[]>(CONSENT_CONTROLS).map(c => c.label)).toEqual(['Accept all', 'Reject all']);
  });

  it('lists an unnamed box inside a fixed container named for cookies', () => {
    inPage(
      `document.body.innerHTML = '<div id="cookie-root" style="position: fixed"><div><p>Hello</p><button>Reject all</button></div></div>'`
    );

    expect(inPage<ConsentControl[]>(CONSENT_CONTROLS).map(c => c.label)).toEqual(['Reject all']);
  });

  it('declines a named cookie banner that also links to the terms', async () => {
    inPage(
      `document.body.innerHTML = '<div role="dialog" class="qc-cmp2-container"><p>We use cookies. See our Terms of Service.</p><button>Accept all</button><button>Reject all</button></div>'`
    );
    const page = {
      evaluate: async (expression: string) => inPage<unknown>(expression),
      click: vi.fn(async (ref: string) => ref),
    };

    expect(await dismissConsent(page, { rounds: 1, pauseMs: 0 }, new AbortController().signal)).toEqual(['Reject all']);
  });

  it.each([
    ['Didomi', '<div role="dialog" id="didomi-notice"><p>We and our partners</p><button>Reject all</button></div>'],
    ['iubenda', '<div id="iubenda-cs-banner" style="position: fixed"><p>Notice</p><button>Reject all</button></div>'],
  ])('lists a %s banner by its product name', (_name, html) => {
    inPage(`document.body.innerHTML = '${html}'`);

    expect(inPage<ConsentControl[]>(CONSENT_CONTROLS).map(c => c.label)).toEqual(['Reject all']);
  });

  it.each([
    [
      'an OAuth consent prompt',
      '<div role="dialog" id="oauth-consent"><p>Example app wants to read your profile.</p><button>Allow</button><button>Not now</button></div>',
    ],
    [
      'an AI call recording consent',
      '<div role="dialog" class="ai-consent-modal"><p>Let the assistant record this call?</p><button>I agree</button><button>Later</button></div>',
    ],
    [
      'a marketing consent block',
      '<div class="marketing-consent" style="position: fixed"><p>Hear from us</p><button>Allow emails</button></div>',
    ],
  ])('never accepts in %s, though it is named for consent', async (_name, html) => {
    inPage(`document.body.innerHTML = '${html}'`);
    const page = {
      evaluate: async (expression: string) => inPage<unknown>(expression),
      click: vi.fn(async (ref: string) => ref),
    };

    expect(await dismissConsent(page, { rounds: 3, pauseMs: 0 }, new AbortController().signal)).toEqual([]);
    expect(page.click).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a team invite',
      '<p>Join Acme? By joining you consent to share your profile.</p><button>Accept</button><button>Decline</button>',
    ],
    [
      'an order tracking prompt',
      '<p>Turn on order tracking for this store?</p><button>Allow</button><button>Deny</button>',
    ],
    ['new terms', '<p>I consent to the new terms of service.</p><button>I agree</button>'],
    ['an issue tracking prompt', '<p>Enable tracking for this issue?</p><button>OK</button><button>Cancel</button>'],
    [
      'a location prompt',
      '<p>Share location to improve your privacy report</p><button>Allow</button><button>Not now</button>',
    ],
    [
      'updated terms that mention cookies',
      '<p>We have updated our Terms of Service and Privacy Policy, including how we use cookies.</p><button>I agree</button>',
    ],
    [
      'a GDPR data processing agreement',
      '<p>Data processing agreement (GDPR) for your workspace</p><button>Accept</button><button>Not now</button>',
    ],
    [
      'a privacy policy update',
      '<h2>Our Privacy Policy has changed</h2><p>We updated how we use cookies and similar technologies.</p><button>I agree</button><button>Later</button>',
    ],
    [
      'a GDPR data export prompt',
      '<p>Under GDPR you can export your account data. Start the export now?</p><button>Allow</button><button>Not now</button>',
    ],
    [
      'a newsletter with a cookie policy link',
      '<p>Get our newsletter</p><button>OK</button><footer><a href="/cookies">Cookie policy</a></footer>',
    ],
    [
      'a settings dialog that is not about cookies',
      '<p>Notification settings</p><button>Save my choices</button><button>Accept all</button>',
    ],
    [
      'an unnamed dialog that says it uses cookies',
      '<p>We use cookies to improve your experience.</p><button>Accept all</button><button>Reject all</button>',
    ],
  ])('never clicks in %s, which is not a cookie banner', async (_name, body) => {
    inPage(`document.body.innerHTML = '<div role="dialog">${body}</div>'`);
    const page = {
      evaluate: async (expression: string) => inPage<unknown>(expression),
      click: vi.fn(async (ref: string) => ref),
    };

    expect(await dismissConsent(page, { rounds: 3, pauseMs: 0 }, new AbortController().signal)).toEqual([]);
    expect(page.click).not.toHaveBeenCalled();
  });

  it('finds nothing when there is no banner', () => {
    inPage(`document.body.innerHTML = '<main><h1>Home</h1><button>Accept invite</button></main>'`);

    expect(inPage<ConsentControl[]>(CONSENT_CONTROLS)).toEqual([]);
  });
});

describe('chooseConsentControl', () => {
  it.each([
    [['Accept all', 'Reject all'], 'Reject all'],
    [['Allow all cookies', 'Only necessary'], 'Only necessary'],
    [['Accept', 'Use necessary cookies only'], 'Use necessary cookies only'],
    [['I agree', 'Decline'], 'Decline'],
    [['Accept', 'Close'], 'Close'],
    [['Accept essential and analytics cookies', 'Reject all'], 'Reject all'],
    [['Accept essential and analytics cookies', 'Use necessary cookies only'], 'Use necessary cookies only'],
    [['Accept all', 'Manage preferences'], 'Manage preferences'],
    [['Accept recommended settings', 'Manage'], 'Manage'],
    [['Accept all', 'Manage consent'], 'Manage consent'],
    [['Accept all', 'Consent preferences'], 'Consent preferences'],
    [['Accept all', 'Cookie consent settings'], 'Cookie consent settings'],
  ])('from %j picks %s', (labels, expected) => {
    expect(chooseConsentControl(labels.map(label => control(label)))?.label).toBe(expected);
  });

  it('never accepts, even when the banner offers nothing else', () => {
    expect(chooseConsentControl([control('Got it')])).toBeUndefined();
    expect(chooseConsentControl([control('OK'), control('Accept all')])).toBeUndefined();
  });

  it('never accepts when a decline exists but cannot be clicked safely', () => {
    expect(chooseConsentControl([control('Accept'), control('Decline', { link: true })])).toBeUndefined();
    expect(chooseConsentControl([control('Accept'), control('Reject all', { submits: true })])).toBeUndefined();
  });

  it('never accepts once the banner settings were opened', () => {
    expect(chooseConsentControl([control('Accept all')], true)).toBeUndefined();
    expect(chooseConsentControl([control('Save and accept'), control('Accept all')], true)).toBeUndefined();
    expect(chooseConsentControl([control('Reject all'), control('Accept all')], true)?.label).toBe('Reject all');
  });

  it('saves choices only in settings it opened, and only when no decline is offered', () => {
    expect(chooseConsentControl([control('Save preferences'), control('Accept all')], true)?.label).toBe(
      'Save preferences'
    );
    expect(chooseConsentControl([control('Confirm my choices', { submits: true })], true)?.label).toBe(
      'Confirm my choices'
    );
    expect(
      chooseConsentControl([control('Save my choices'), control('Reject all', { link: true })], true)
    ).toBeUndefined();
    expect(chooseConsentControl([control('Save my choices', { link: true })], true)).toBeUndefined();
    expect(chooseConsentControl([control('Save my choices'), control('Accept all')])).toBeUndefined();
  });

  it('never picks a submit, a link or an account-changing control', () => {
    expect(chooseConsentControl([control('Save preferences'), control('Learn more')])).toBeUndefined();
    expect(chooseConsentControl([control('Settings', { link: true }), control('Save and accept')])).toBeUndefined();
    expect(chooseConsentControl([control('Accept', { submits: true })])).toBeUndefined();
    expect(chooseConsentControl([])).toBeUndefined();
  });
});

describe('dismissConsent', () => {
  it('clicks round by round until no banner is left, within the bound', async () => {
    const rounds = [[control('Manage'), control('Accept')], [control('Reject all')], []];
    let round = 0;
    const page = {
      evaluate: vi.fn(async () => rounds[round] ?? []),
      click: vi.fn(async (ref: string) => {
        round += 1;
        return ref;
      }),
    };

    expect(await dismissConsent(page, { rounds: 5, pauseMs: 0 }, new AbortController().signal)).toEqual([
      'Manage',
      'Reject all',
    ]);
  });

  const panel = (rounds: ConsentControl[][]) => {
    let round = 0;
    return {
      evaluate: vi.fn(async () => rounds[round] ?? []),
      click: vi.fn(async (ref: string) => {
        round += 1;
        return ref;
      }),
    };
  };

  it('saves an opened settings panel that offers only Save and Accept all', async () => {
    const page = panel([
      [control('Manage preferences'), control('Accept all')],
      [control('Save my choices'), control('Accept all')],
    ]);

    expect(await dismissConsent(page, { rounds: 3, pauseMs: 0 }, new AbortController().signal)).toEqual([
      'Manage preferences',
      'Save my choices',
    ]);
  });

  it('rejects in an opened settings panel that offers Reject', async () => {
    const page = panel([
      [control('Manage preferences'), control('Accept all')],
      [control('Save my choices'), control('Reject all'), control('Accept all')],
    ]);

    expect(await dismissConsent(page, { rounds: 3, pauseMs: 0 }, new AbortController().signal)).toEqual([
      'Manage preferences',
      'Reject all',
    ]);
  });

  it('never clicks Save in a settings panel it did not open', async () => {
    const page = panel([[control('Save my choices'), control('Accept all')]]);

    expect(await dismissConsent(page, { rounds: 3, pauseMs: 0 }, new AbortController().signal)).toEqual([]);
    expect(page.click).not.toHaveBeenCalled();
  });

  it('stops at the round bound on a banner that never goes away', async () => {
    const page = { evaluate: vi.fn(async () => [control('Decline')]), click: vi.fn(async (ref: string) => ref) };

    expect(await dismissConsent(page, { rounds: 2, pauseMs: 0 }, new AbortController().signal)).toHaveLength(2);
    expect(page.click).toHaveBeenCalledTimes(2);
  });

  it('gives up quietly when the page cannot be read or clicked', async () => {
    const unreadable = { evaluate: vi.fn(async () => 'nope'), click: vi.fn(async (ref: string) => ref) };
    expect(await dismissConsent(unreadable, { rounds: 2, pauseMs: 0 }, new AbortController().signal)).toEqual([]);

    const unclickable = {
      evaluate: vi.fn(async () => [control('Decline')]),
      click: vi.fn(async () => Promise.reject(new Error('gone'))),
    };
    expect(await dismissConsent(unclickable, { rounds: 2, pauseMs: 0 }, new AbortController().signal)).toEqual([]);
  });
});
