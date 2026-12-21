import { describe, it, expect, vi, beforeEach } from 'vitest';

const db = vi.hoisted(() => ({ findUser: vi.fn(), findSubscriber: vi.fn() }));
vi.mock('@bike4mind/database/models/auth/UserModel', () => ({
  userRepository: { findById: db.findUser },
}));
vi.mock('@bike4mind/database/models/auth/SubscriberModel', () => ({
  subscriberRepository: { findById: db.findSubscriber },
}));

import {
  PREVIEW_TRACKING_TOKEN,
  buildCampaignVariables,
  jobVariablesToRecord,
  personalizeCampaignContent,
  renderCampaignEmail,
  renderCampaignForRecipient,
  buildWebVersionSnapshot,
  renderCampaignWebVersion,
} from './renderCampaign';

const baseUrl = 'https://app.example.com';
const template = (subject: string, htmlContent: string, textContent?: string) => ({
  subject,
  htmlContent,
  textContent,
});
const render = (t: ReturnType<typeof template>, variables: Record<string, string>, trackingToken = 'tok') =>
  renderCampaignEmail({ template: t, variables, trackingToken, baseUrl });

describe('renderCampaignEmail', () => {
  it('HTML-escapes substituted values but leaves the subject and text unescaped', () => {
    const out = render(template('Hi {{userName}}', '<p>Hello {{userName}}</p>', 'Hi {{userName}}'), {
      userName: '<img src=x onerror=alert(1)>',
    });
    expect(out.html).not.toContain('<img src=x');
    expect(out.html).toContain('&lt;img');
    expect(out.subject).toBe('Hi <img src=x onerror=alert(1)>');
    expect(out.text).toBe('Hi <img src=x onerror=alert(1)>');
  });

  it('does not expand $-patterns in a value into raw template text', () => {
    const out = render(template('{{a}}', 'A{{a}}B{{b}}'), { a: '$&', b: '$1' });
    expect(out.subject).toBe('$&');
    expect(out.html).toContain('A$&amp;B$1');
  });

  it('matches regex-special keys literally', () => {
    const out = render(template('{{a.b}} {{axb}} {{(x)}}', '<p>x</p>'), { 'a.b': 'dot', '(x)': 'paren' });
    // An unescaped `a.b` pattern would also have matched `axb`.
    expect(out.subject).toBe('dot {{axb}} paren');
  });

  it('puts the tokenised unsubscribe page behind both unsubscribeUrl and preferencesUrl', () => {
    const out = render(
      template('hi', '<a href="{{unsubscribeUrl}}">U</a><a href="{{preferencesUrl}}">P</a>'),
      {},
      'tok-123'
    );
    const url = 'https://app.example.com/email/unsubscribe#token=tok-123';
    expect(out.html).toContain(`href="${url}">U`);
    expect(out.html).toContain(`href="${url}">P`);
    expect(out.html).not.toContain('#unsubscribe"');
  });

  it('keeps the real unsubscribe link over a stored job variable of that name, or one that injects it', () => {
    const out = render(template('{{promo}}', '<p>{{unsubscribeUrl}}</p><p>{{preferencesUrl}}</p>'), {
      unsubscribeUrl: 'custom',
      preferencesUrl: 'custom',
      promo: '{{unsubscribeUrl}}',
    });
    expect(out.html).not.toContain('custom');
    expect(out.html).toContain('<p>https://app.example.com/email/unsubscribe#token=');
    expect(out.subject).toBe('{{unsubscribeUrl}}');
  });

  it('adds the open pixel before </body> and wraps only http(s) links', () => {
    const out = render(
      template('hi', '<body><a href="https://example.com/x">x</a><a href=\'mailto:a@b.c\'>m</a></body>'),
      {},
      'tok-1'
    );
    expect(out.html).toContain(
      `href="${baseUrl}/api/email/track/click/tok-1?url=${encodeURIComponent('https://example.com/x')}"`
    );
    expect(out.html).toContain("href='mailto:a@b.c'");
    expect(out.html).toMatch(/\/api\/email\/track\/open\/tok-1" [^>]*\/><\/body>$/);
  });

  it('adds no tracking for the preview token but keeps the real unsubscribe URL', () => {
    const out = render(
      template('hi', '<body><a href="https://example.com/x">x</a><a href="{{unsubscribeUrl}}">u</a></body>'),
      {},
      PREVIEW_TRACKING_TOKEN
    );
    expect(out.html).not.toContain('/api/email/track/');
    expect(out.html).toContain('href="https://example.com/x"');
    expect(out.html).toContain(`${baseUrl}/email/unsubscribe#token=${PREVIEW_TRACKING_TOKEN}`);
  });

  it('derives the text from the HTML when the template has none, with real link targets and no pixel', () => {
    const out = render(
      template(
        'hi',
        '<p>Hi {{userName}}, see <a href="https://example.com/news">news</a>.</p><p><a href="{{unsubscribeUrl}}">Unsubscribe</a></p>'
      ),
      { userName: 'A & B' },
      'tok-9'
    );
    expect(out.text).toBe(
      'Hi A & B, see news (https://example.com/news).\n\nUnsubscribe (https://app.example.com/email/unsubscribe#token=tok-9)'
    );
    expect(out.text).not.toContain('/api/email/track/');
  });

  it('keeps every query parameter of an entity-encoded href in both the tracked HTML and the text part', () => {
    const href =
      'https://app.example.com/?utm_source=newsletter&amp;utm_medium=email&amp;utm_campaign=c-2026-12&amp;utm_content=cta';
    const intended =
      'https://app.example.com/?utm_source=newsletter&utm_medium=email&utm_campaign=c-2026-12&utm_content=cta';
    const out = render(
      template('hi', `<p><a href="${href}">Open</a></p><p><a href="{{unsubscribeUrl}}">Unsubscribe</a></p>`),
      {},
      'tok-7'
    );
    const tracked = out.html.match(/href="([^"]*\/api\/email\/track\/click\/[^"]*)"/)?.[1];
    expect(new URL(tracked ?? '').searchParams.get('url')).toBe(intended);
    expect(out.html).not.toContain('amp%3B');
    expect(out.html).toContain('href="https://app.example.com/email/unsubscribe#token=tok-7"');
    expect(out.text).toBe(`Open (${intended})\n\nUnsubscribe (https://app.example.com/email/unsubscribe#token=tok-7)`);
  });

  it('uses the subject override in place of the template subject', () => {
    const out = render(template('Template {{userName}}', '<p>x</p>'), { userName: 'Ada' });
    expect(out.subject).toBe('Template Ada');
    const overridden = renderCampaignEmail({
      template: template('Template {{userName}}', '<p>x</p>'),
      subjectOverride: 'Override {{userName}}',
      variables: { userName: 'Ada' },
      trackingToken: 'tok',
      baseUrl,
    });
    expect(overridden.subject).toBe('Override Ada');
  });

  it.each(['', '   '])('falls back to the template subject for an empty override %j', subjectOverride => {
    const out = renderCampaignEmail({
      template: template('Template {{userName}}', '<p>x</p>'),
      subjectOverride,
      variables: { userName: 'Ada' },
      trackingToken: 'tok',
      baseUrl,
    });
    expect(out.subject).toBe('Template Ada');
  });
});

describe('bonus links', () => {
  it('resolves bonus links and sends an unknown {{gearLink:<key>}} to the Gears page', () => {
    const { text, html } = render(
      template('hi', '<a href="{{gearLink:gone}}">x</a>', '{{gearLink}} {{gearLink:image-dec20}} {{gearLink:gone}}'),
      {
        gearLink: 'https://app.example.com/gears?gear=voice-dec18',
        'gearLink:image-dec20': 'https://app.example.com/gears?gear=image-dec20',
      }
    );
    expect(text).toBe(
      'https://app.example.com/gears?gear=voice-dec18 https://app.example.com/gears?gear=image-dec20 https://app.example.com/gears'
    );
    expect(html).not.toContain('{{gearLink');
  });

  it('lets a job variable override a bonus link', () => {
    const vars = buildCampaignVariables({
      job: { variables: { gearLink: 'https://example.com/custom' } },
      recipient: { email: 'a@example.com' },
      now: new Date(0),
      gearLinks: { gearLink: 'https://app.example.com/gears?gear=voice-dec18' },
    });
    expect(vars.gearLink).toBe('https://example.com/custom');
  });
});

describe('preheader', () => {
  const hidden = (inner: string) =>
    `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all" aria-hidden="true">${inner}</div>`;
  const withPreheader = (htmlContent: string, preheader: string, textContent?: string) => ({
    ...template('s', htmlContent, textContent),
    preheader,
  });

  it('goes in as the first element after <body> and the first line of the derived text, once', () => {
    const out = render(withPreheader('<html><body class="x"><p>Body</p></body></html>', 'Teaser for {{userName}}'), {
      userName: 'Ada',
    });
    expect(out.html).toContain(`<body class="x">${hidden('Teaser for Ada')}<p>Body</p>`);
    expect(out.text).toBe('Teaser for Ada\n\nBody');
    expect(out.preheader).toBe('Teaser for Ada');
  });

  it('is prepended when the template has no body tag, and leads an explicit text part', () => {
    const out = render(withPreheader('<p>Body</p>', 'Teaser', 'Plain body'), {});
    expect(out.html.startsWith(`${hidden('Teaser')}<p>Body</p>`)).toBe(true);
    expect(out.text).toBe('Teaser\n\nPlain body');
  });

  it('HTML-escapes substituted values in the HTML copy only', () => {
    const out = render(withPreheader('<body></body>', 'Hi {{userName}}'), { userName: '<b>&$&' });
    expect(out.html).toContain(hidden('Hi &lt;b&gt;&amp;$&amp;'));
    expect(out.text.split('\n')[0]).toBe('Hi <b>&$&');
  });

  it('HTML-escapes the author-typed preheader text too', () => {
    const out = render(withPreheader('<body></body>', '<i>Sale</i> & more'), {});
    expect(out.html).toContain(hidden('&lt;i&gt;Sale&lt;/i&gt; &amp; more'));
    expect(out.preheader).toBe('<i>Sale</i> & more');
  });

  it.each(['', '   '])('adds nothing for an empty preheader %j', preheader => {
    const out = render(withPreheader('<body><p>Body</p></body>', preheader), {});
    expect(out.html).not.toContain('display:none;max-height:0');
    expect(out.text).toBe('Body');
    expect(out.preheader).toBe('');
  });
});

describe('personalizeCampaignContent', () => {
  it('uses the given unsubscribe URL and adds no tracking', () => {
    const out = personalizeCampaignContent({
      template: template('hi', '<body><a href="https://example.com">x</a>{{unsubscribeUrl}}</body>'),
      variables: {},
      unsubscribeUrl: '#unsubscribe-test',
    });
    expect(out.html).toBe('<body><a href="https://example.com">x</a>#unsubscribe-test</body>');
  });
});

describe('buildCampaignVariables', () => {
  const now = new Date('2026-01-02T03:04:05Z');

  it('accepts Map, object and empty job variables', () => {
    expect(jobVariablesToRecord(new Map([['a', '1']]))).toEqual({ a: '1' });
    expect(jobVariablesToRecord({ a: '1' })).toEqual({ a: '1' });
    expect(jobVariablesToRecord(undefined)).toEqual({});
  });

  it('lets recipient and system variables win over a job variable of the same name', () => {
    const vars = buildCampaignVariables({
      job: { variables: { userEmail: 'spoof@example.com', promo: 'X' } },
      recipient: { email: 'ada@example.com' },
      now,
    });
    expect(vars.userEmail).toBe('ada@example.com');
    expect(vars.promo).toBe('X');
    expect(vars.userName).toBe('ada');
    expect(vars.userFirstName).toBe('ada');
    expect(vars.date).toBe(now.toLocaleDateString());
  });

  const offer = { key: 'offerEndsAt', kind: 'offerEndsAt' as const, offsetHours: 48 };

  it('counts an offerEndsAt rule from the send start, in UTC with a zone label', () => {
    const vars = buildCampaignVariables({
      job: { variables: {}, computedVariables: [offer] },
      recipient: { email: 'ada@example.com' },
      now,
      sendStartedAt: new Date('2026-03-31T23:30:00Z'),
    });
    expect(vars.offerEndsAt).toBe('2026-04-02 23:30 UTC');
  });

  it('counts from now when the job has not been sent, and lets a recipient variable win', () => {
    const vars = buildCampaignVariables({
      job: { variables: {}, computedVariables: [offer, { ...offer, key: 'userEmail', offsetHours: 1 }] },
      recipient: { email: 'ada@example.com' },
      now,
      sendStartedAt: null,
    });
    expect(vars.offerEndsAt).toBe('2026-01-04 03:04 UTC');
    expect(vars.userEmail).toBe('ada@example.com');
  });

  it('lets a bonus deadline win over a job or computed variable of the same name', () => {
    const vars = buildCampaignVariables({
      job: {
        variables: { bonusEndsAt: 'spoof', 'bonusClaimBy:voice': 'spoof' },
        computedVariables: [{ ...offer, key: 'bonusEndsAt' }],
      },
      recipient: { email: 'ada@example.com' },
      now,
      gearLinks: { gearLink: 'https://app.example.com/gears' },
      bonusDeadlines: { bonusEndsAt: 'Monday CT', 'bonusClaimBy:voice': 'Later CT' },
    });
    expect(vars.bonusEndsAt).toBe('Monday CT');
    expect(vars['bonusClaimBy:voice']).toBe('Later CT');
    expect(vars.gearLink).toBe('https://app.example.com/gears');
  });
});

describe('renderCampaignForRecipient', () => {
  beforeEach(() => {
    db.findUser.mockReset();
    db.findSubscriber.mockReset();
  });

  it('names a subscriber from firstName and lastName', async () => {
    db.findSubscriber.mockResolvedValue({ firstName: 'Grace', lastName: 'Hopper' });
    const out = await renderCampaignForRecipient({
      job: { variables: {} },
      template: template('{{userFirstName}}', '<p>{{userName}}</p>'),
      recipientId: 's1',
      recipientType: 'subscriber',
      email: 'grace@example.com',
      trackingToken: 'tok',
      baseUrl,
    });
    expect(out.subject).toBe('Grace');
    expect(out.html).toContain('<p>Grace Hopper</p>');
  });

  it('falls back to the email local part when the lookup fails', async () => {
    db.findUser.mockRejectedValue(new Error('db down'));
    const out = await renderCampaignForRecipient({
      job: { variables: {} },
      template: template('{{userName}}', '<p>x</p>'),
      recipientId: 'u1',
      recipientType: 'user',
      email: 'ada@example.com',
      trackingToken: 'tok',
      baseUrl,
    });
    expect(out.subject).toBe('ada');
  });

  it('substitutes a computed variable into the rendered email', async () => {
    db.findUser.mockResolvedValue({ name: 'Ada' });
    const out = await renderCampaignForRecipient({
      job: { variables: {}, computedVariables: [{ key: 'ends', kind: 'offerEndsAt', offsetHours: 2 }] },
      template: template('Ends {{ends}}', '<p>{{ends}}</p>'),
      recipientId: 'u1',
      recipientType: 'user',
      email: 'ada@example.com',
      trackingToken: 'tok',
      baseUrl,
      sendStartedAt: new Date('2026-01-02T03:04:05Z'),
    });
    expect(out.subject).toBe('Ends 2026-01-02 05:04 UTC');
    expect(out.text).toContain('2026-01-02 05:04 UTC');
  });
});

describe('{{webVersionUrl}}', () => {
  it('links the web version page of the job token', () => {
    const out = renderCampaignEmail({
      template: template('S', '<p>x</p>', 'Online: {{webVersionUrl}}'),
      variables: {},
      trackingToken: 'tok',
      baseUrl,
      webVersionToken: 'AbCdEfGhIjKlMnOpQrStUv',
    });
    expect(out.text).toBe(`Online: ${baseUrl}/email/view/AbCdEfGhIjKlMnOpQrStUv`);
  });

  it('is empty for a job without a token', () => {
    expect(render(template('S', '<p>x</p>', '[{{webVersionUrl}}]'), {}).text).toBe('[]');
  });

  it('cannot be replaced by a job variable of that name', () => {
    expect(
      render(template('S', '<p>x</p>', '[{{webVersionUrl}}]'), { webVersionUrl: 'https://evil.example' }).text
    ).toBe('[]');
  });
});

describe('renderCampaignWebVersion', () => {
  const job = {
    variables: new Map([['offer', 'Spring <sale>']]),
    computedVariables: [{ key: 'ends', kind: 'offerEndsAt' as const, offsetHours: 24 }],
  };
  const sentAt = new Date('2026-03-01T10:00:00Z');
  const webVersionToken = 'AbCdEfGhIjKlMnOpQrStUv';
  const renderWebVersion = (tpl: ReturnType<typeof template>, subject?: string) =>
    renderCampaignWebVersion({
      snapshot: buildWebVersionSnapshot({ job: { ...job, subject }, template: tpl, sentAt }),
      webVersionToken,
      baseUrl,
    });
  const html =
    '<html><body><p>Hi {{userFirstName}} {{userName}} {{userEmail}} {{recipientEmail}}: {{offer}} until {{ends}}</p>' +
    '<a href="https://shop.example.com">Shop</a><a href="{{unsubscribeUrl}}">U</a><a href="{{preferencesUrl}}">P</a>' +
    '<a href="{{webVersionUrl}}">W</a></body></html>';

  it('fills recipient variables with neutral values and keeps the job and computed variables', () => {
    const out = renderWebVersion(template('{{offer}} for {{userFirstName}}', html));
    expect(out.subject).toBe('Spring <sale> for there');
    expect(out.html).toContain('<p>Hi there there  : Spring &lt;sale&gt; until 2026-03-02 10:00 UTC</p>');
  });

  it('freezes computed variables at the send anchor, not at render time', () => {
    const snapshot = buildWebVersionSnapshot({ job, template: template('S', html), sentAt });
    expect(snapshot.variables.ends).toBe('2026-03-02 10:00 UTC');
    expect(snapshot.sentAt).toBe(sentAt);
  });

  it('keeps the bonus links the send used, frozen in the snapshot', () => {
    const gearLinks = {
      gearLink: `${baseUrl}/gears?gear=spring`,
      'gearLink:spring': `${baseUrl}/gears?gear=spring`,
    };
    const snapshot = buildWebVersionSnapshot({
      job,
      template: template('S', '<a href="{{gearLink}}">A</a><a href="{{gearLink:spring}}">B</a>'),
      sentAt,
      gearLinks,
    });
    const out = renderCampaignWebVersion({ snapshot, webVersionToken, baseUrl });
    expect(out.html).toBe(`<a href="${baseUrl}/gears?gear=spring">A</a><a href="${baseUrl}/gears?gear=spring">B</a>`);
  });

  it('keeps the bonus deadlines the send used, over a job variable of the same name', () => {
    const snapshot = buildWebVersionSnapshot({
      job: { ...job, variables: new Map([['bonusEndsAt', 'stale']]) },
      template: template('S', '<p>{{bonusEndsAt}} / {{bonusClaimBy:spring}}</p>'),
      sentAt,
      bonusDeadlines: { bonusEndsAt: 'Monday CT', 'bonusClaimBy:spring': 'Friday CT' },
    });
    const out = renderCampaignWebVersion({ snapshot, webVersionToken, baseUrl });
    expect(out.html).toBe('<p>Monday CT / Friday CT</p>');
  });

  it('uses the job subject over the template subject, as the send does', () => {
    expect(renderWebVersion(template('Template {{offer}}', html), 'Job {{offer}}').subject).toBe('Job Spring <sale>');
    expect(renderWebVersion(template('Template {{offer}}', html), '  ').subject).toBe('Template Spring <sale>');
  });

  it('has no open pixel or click tracking, and links unsubscribe and preferences to the signed-in settings', () => {
    const out = renderWebVersion(template('S', html));
    expect(out.html).not.toContain('/api/email/track/');
    expect(out.html).toContain('<a href="https://shop.example.com">Shop</a>');
    expect(out.html).toContain(`<a href="${baseUrl}/profile?tab=settings&amp;subtab=general">U</a>`);
    expect(out.html).toContain(`<a href="${baseUrl}/profile?tab=settings&amp;subtab=general">P</a>`);
    expect(out.html).toContain(`<a href="${baseUrl}/email/view/AbCdEfGhIjKlMnOpQrStUv">W</a>`);
  });
});
