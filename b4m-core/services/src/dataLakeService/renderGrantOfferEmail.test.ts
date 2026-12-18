import { describe, it, expect } from 'vitest';
import { renderGrantOfferEmail } from './renderGrantOfferEmail';

describe('renderGrantOfferEmail', () => {
  it('tells the recipient nothing changes until they accept, with the expiry', () => {
    const { subject, html } = renderGrantOfferEmail({
      kind: 'offered',
      lakeName: 'Lake One',
      role: 'curator',
      counterpartName: 'Olive',
      expiresAt: new Date('2027-01-05T00:00:00Z'),
    });
    expect(subject).toBe('You have been offered access to "Lake One"');
    expect(html).toContain('Olive has offered you curator access');
    expect(html).toContain('2027-01-05');
  });

  it('escapes the lake name and strips newlines from the subject', () => {
    const { subject, html } = renderGrantOfferEmail({ kind: 'declined', lakeName: '<b>x</b>\nBcc: y', role: 'reader' });
    expect(subject).not.toMatch(/[\r\n]/);
    expect(html).not.toContain('<b>x</b>');
  });

  it('renders the outcome emails', () => {
    expect(renderGrantOfferEmail({ kind: 'accepted', lakeName: 'L', role: 'reader' }).subject).toContain('accepted');
    expect(renderGrantOfferEmail({ kind: 'declined', lakeName: 'L', role: 'reader' }).html).toContain(
      'Nothing was granted'
    );
  });
});
