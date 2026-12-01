import { describe, expect, it } from 'vitest';
import { detectionCaseBriefSchema, type DetectionCaseBrief } from '@bike4mind/common';
import { accountShape, maskEmail } from './accountShape';
import { buildDetectionCaseBrief, type CaseBriefAccountInput } from './caseBrief';

// Every address below is synthetic and only reproduces the SHAPE of a reviewed case.
const T0 = new Date('2026-11-01T12:00:00Z');
const DEVICE = '390x844|3|Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148';
const OTHER_DEVICE = '1920x1080|1|Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0';

type Spec = {
  id: string;
  email: string;
  username: string;
  name: string;
  minutesAfter: number;
  spent?: number;
  grant?: number | null;
  status?: 'active' | 'suspended';
  devices?: string[];
  ip?: string | null;
  asn?: number | null;
  hosting?: boolean | null;
  role?: 'named' | 'peer';
};

function account(spec: Spec): CaseBriefAccountInput {
  return {
    account: {
      userId: spec.id,
      status: spec.status ?? 'active',
      maskedEmail: maskEmail(spec.email),
      email: spec.email,
      username: spec.username,
      signedUpAt: new Date(T0.getTime() + spec.minutesAfter * 60_000),
      spent30d: spec.spent ?? 0,
      grantCredits: spec.grant === undefined ? 2000 : spec.grant,
      balance: 0,
      activeApiKeys: 0,
      shape: accountShape(spec.email, spec.username),
    },
    role: spec.role ?? 'named',
    displayName: spec.name,
    emailDomain: spec.email.split('@')[1],
    deviceKeys: spec.devices ?? [],
    signupIp: spec.ip === undefined ? '198.51.100.20' : spec.ip,
    signupAsn: spec.asn === undefined ? 64501 : spec.asn,
    hostingNetwork: spec.hosting === undefined ? false : spec.hosting,
  };
}

const keys = (brief: DetectionCaseBrief) => brief.reasons.map(reason => reason.key);

describe('buildDetectionCaseBrief: reviewed abuse cases', () => {
  it('two Gmail accounts with random plus-tags on one device, 2 minutes apart', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'sunset42+k3x9qz7w2m@gmail.com',
        username: 'sally',
        name: 'Sally',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'river77+p8d2mv5t1x@gmail.com',
        username: 'sunny',
        name: 'Sunny',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(brief.recommendedVerdict).toBe('confirmed_abuse');
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['a', 'b'] });
    expect(keys(brief)).toEqual(
      expect.arrayContaining(['shared_device', 'random_plus_tags', 'close_signups', 'distinct_names'])
    );
    expect(brief.reasons.find(reason => reason.key === 'close_signups')?.text).toBe('Signed up 2 minutes apart');
  });

  it('a new dotted Gmail account on the device of a sibling that drained its grant', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'old',
        email: 'quietharbor@gmail.com',
        username: 'harbor',
        name: 'Lee',
        minutesAfter: 0,
        spent: 1831,
        devices: [DEVICE],
      }),
      account({
        id: 'new',
        email: 'a.b.c.d.e5@gmail.com',
        username: 'qz',
        name: 'Kim',
        minutesAfter: 600,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(keys(brief)).toEqual(expect.arrayContaining(['dotted_gmail', 'sibling_drained_grant']));
    expect(brief.reasons.find(reason => reason.key === 'sibling_drained_grant')?.text).toBe(
      'A sibling account spent 1,831 of its 2,000 credit grant'
    );
  });

  it('plus-tagged Hotmail and Outlook accounts with keyboard-mash usernames, 13 minutes apart', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'meadow31+t7k2x9qw4z@hotmail.com',
        username: 'asefsafgas',
        name: 'Alex Moss',
        minutesAfter: 0,
        spent: 1043,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'meadow32+m4r8v2kq9j@outlook.com',
        username: 'asfadsfasd',
        name: 'Sam Reed',
        minutesAfter: 13,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(keys(brief)).toEqual(expect.arrayContaining(['random_plus_tags', 'keyboard_mash_username']));
  });

  it('two generated addresses on a disposable domain, 4 minutes apart: block the domain', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'hovibo1043@mailinator.com',
        username: 'hovibo',
        name: 'Hovi',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'mevel98854@mailinator.com',
        username: 'mevel',
        name: 'Mevel',
        minutesAfter: 4,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(brief.recommendedAction).toEqual({ kind: 'block_domain', domain: 'mailinator.com', userIds: ['a', 'b'] });
    expect(brief.reasons.find(reason => reason.key === 'disposable_domain')?.text).toBe(
      'Disposable email domain (mailinator.com) on 2 accounts'
    );
  });

  it('suspends only the accounts that are still active', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'sunset42+k3x9qz7w2m@gmail.com',
        username: 'sally',
        name: 'Sally',
        minutesAfter: 0,
        devices: [DEVICE],
        status: 'suspended',
      }),
      account({
        id: 'b',
        email: 'river77+p8d2mv5t1x@gmail.com',
        username: 'sunny',
        name: 'Sunny',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['b'] });
  });

  it('recommends no action when every device-linked account is already suspended', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'sunset42+k3x9qz7w2m@gmail.com',
        username: 'sally',
        name: 'Sally',
        minutesAfter: 0,
        devices: [DEVICE],
        status: 'suspended',
      }),
      account({
        id: 'b',
        email: 'river77+p8d2mv5t1x@gmail.com',
        username: 'sunny',
        name: 'Sunny',
        minutesAfter: 2,
        devices: [DEVICE],
        status: 'suspended',
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(brief.recommendedAction).toEqual({ kind: 'none' });
  });
});

describe('buildDetectionCaseBrief: reviewed legitimate cases', () => {
  it('a school address and a personal Gmail with the same name, nothing spent', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'jordan.park@school.example.edu',
        username: 'jpark',
        name: 'Jordan Park',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'jordanpark@gmail.com',
        username: 'jordanp',
        name: 'Jordan Park',
        minutesAfter: 1,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_legitimate');
    expect(brief.recommendedVerdict).toBe('legitimate_human');
    expect(brief.recommendedAction).toEqual({ kind: 'none' });
    expect(keys(brief)).toEqual(expect.arrayContaining(['same_name', 'no_farming_markers', 'little_spend']));
  });

  it('the same first name on two personal Gmails with 96 credits spent in total', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'mariasol@gmail.com',
        username: 'mariasol',
        name: 'Maria Sol',
        minutesAfter: 0,
        spent: 60,
      }),
      account({
        id: 'b',
        email: 'maria.work@gmail.com',
        username: 'mariaw',
        name: 'Maria',
        minutesAfter: 6,
        spent: 36,
      }),
    ]);
    expect(brief.conclusion).toBe('likely_legitimate');
    expect(keys(brief)).toContain('same_first_name');
  });
});

describe('buildDetectionCaseBrief: reviewed cases that need a look', () => {
  it('two distinct real-looking names a minute apart with nothing spent', () => {
    const brief = buildDetectionCaseBrief([
      account({ id: 'a', email: 'nora.lane@gmail.com', username: 'noral', name: 'Nora Lane', minutesAfter: 0 }),
      account({ id: 'b', email: 'tomas.berg@gmail.com', username: 'tomasb', name: 'Tomas Berg', minutesAfter: 1 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.recommendedVerdict).toBeNull();
    expect(brief.recommendedAction).toEqual({ kind: 'none' });
    expect(keys(brief)).toEqual(expect.arrayContaining(['distinct_names', 'little_spend']));
  });

  it('distinct names 3 minutes apart, one spent 715', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'nora.lane@gmail.com',
        username: 'noral',
        name: 'Nora Lane',
        minutesAfter: 0,
        spent: 715,
      }),
      account({ id: 'b', email: 'tomas.berg@gmail.com', username: 'tomasb', name: 'Tomas Berg', minutesAfter: 3 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toContain('significant_spend');
  });

  it('the same name, but the first account spent most of its grant and the second is unused', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'eli.stone@gmail.com',
        username: 'elis',
        name: 'Eli Stone',
        minutesAfter: 0,
        spent: 1500,
      }),
      account({ id: 'b', email: 'elistone@gmail.com', username: 'elistone', name: 'Eli Stone', minutesAfter: 9 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toEqual(expect.arrayContaining(['same_name', 'significant_spend']));
  });

  it('an IP-only match on a national carrier, no shared device, 35 minutes apart, both spent', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'ana.ruiz@gmail.com',
        username: 'anar',
        name: 'Ana Ruiz',
        minutesAfter: 0,
        spent: 400,
        devices: [DEVICE],
        ip: '192.0.2.10',
        asn: 64510,
      }),
      account({
        id: 'b',
        email: 'raj.mehta@gmail.com',
        username: 'rajm',
        name: 'Raj Mehta',
        minutesAfter: 35,
        spent: 650,
        devices: [OTHER_DEVICE],
        ip: '192.0.2.10',
        asn: 64510,
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)[0]).toBe('shared_carrier_network');
    expect(brief.headline).toBe('Carrier network match only, no shared device');
    expect(brief.members.every(member => !member.sharesDevice)).toBe(true);
  });
});

describe('buildDetectionCaseBrief: conservative guards', () => {
  it('never concludes abuse from a network match, however strong the markers', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'sunset42+k3x9qz7w2m@gmail.com',
        username: 'asefsafgas',
        name: 'Sally',
        minutesAfter: 0,
      }),
      account({
        id: 'b',
        email: 'river77+p8d2mv5t1x@gmail.com',
        username: 'asfadsfasd',
        name: 'Sunny',
        minutesAfter: 2,
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toContain('shared_carrier_network');
  });

  it('labels an unknown or hosting network as a network-only match', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'nora.lane@gmail.com',
        username: 'noral',
        name: 'Nora Lane',
        minutesAfter: 0,
        hosting: null,
      }),
      account({
        id: 'b',
        email: 'tomas.berg@gmail.com',
        username: 'tomasb',
        name: 'Tomas Berg',
        minutesAfter: 1,
        hosting: true,
      }),
    ]);
    expect(keys(brief)[0]).toBe('ip_only_match');
  });

  it('disposable domains without a shared device still need a look', () => {
    const brief = buildDetectionCaseBrief([
      account({ id: 'a', email: 'hovibo1043@mailinator.com', username: 'hovibo', name: 'Hovi', minutesAfter: 0 }),
      account({ id: 'b', email: 'mevel98854@mailinator.com', username: 'mevel', name: 'Mevel', minutesAfter: 4 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('colleagues on one company domain sharing a device, with no markers, are not abuse', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'dana@acme.example',
        username: 'dana',
        name: 'Dana Fox',
        minutesAfter: 0,
        spent: 300,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'chris@acme.example',
        username: 'chris',
        name: 'Chris Wong',
        minutesAfter: 20,
        spent: 250,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.headline).toBe('Same device, but no farming markers');
  });

  it('a single shape marker on one device-linked account is not enough', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'sunset42+k3x9qz7w2m@gmail.com',
        username: 'sally',
        name: 'Sally',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'tomas.berg@gmail.com',
        username: 'tomasb',
        name: 'Tomas Berg',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.headline).toBe('Same device, but the markers fall short of abuse');
  });

  it('a marked new account is not abuse when the sibling spent little of its grant', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'old',
        email: 'quietharbor@gmail.com',
        username: 'harbor',
        name: 'Lee',
        minutesAfter: 0,
        spent: 300,
        devices: [DEVICE],
      }),
      account({
        id: 'new',
        email: 'a.b.c.d.e5@gmail.com',
        username: 'qz',
        name: 'Kim',
        minutesAfter: 600,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('a balance of 0 with no usage spend counts as no spend, and never as a drained grant', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'old',
        email: 'quietharbor@gmail.com',
        username: 'harbor',
        name: 'Lee',
        minutesAfter: 0,
        spent: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'new',
        email: 'a.b.c.d.e5@gmail.com',
        username: 'qz',
        name: 'Kim',
        minutesAfter: 5,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).not.toContain('sibling_drained_grant');
    expect(keys(brief)).toContain('little_spend');
  });

  it('the same name does not clear accounts that carry farming markers', () => {
    const brief = buildDetectionCaseBrief([
      account({ id: 'a', email: 'sunset42+k3x9qz7w2m@gmail.com', username: 'sally', name: 'Sally', minutesAfter: 0 }),
      account({ id: 'b', email: 'sunset42@gmail.com', username: 'sally2', name: 'Sally', minutesAfter: 2 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('without a known grant, any spend is not little spend', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'jordan.park@school.example.edu',
        username: 'jpark',
        name: 'Jordan Park',
        minutesAfter: 0,
        grant: null,
        spent: 5,
      }),
      account({
        id: 'b',
        email: 'jordanpark@gmail.com',
        username: 'jordanp',
        name: 'Jordan Park',
        minutesAfter: 1,
        grant: null,
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('a single account always needs a look', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'hovibo1043@mailinator.com',
        username: 'hovibo',
        name: 'Hovi',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toEqual(expect.arrayContaining(['single_account', 'disposable_domain']));
  });

  it('reports each member with its gap and device link', () => {
    const brief = buildDetectionCaseBrief([
      account({
        id: 'a',
        email: 'nora.lane@gmail.com',
        username: 'noral',
        name: 'Nora Lane',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'tomas.berg@gmail.com',
        username: 'tomasb',
        name: 'Tomas Berg',
        minutesAfter: 7,
        devices: [DEVICE],
      }),
      account({
        id: 'c',
        email: 'ivy.chen@gmail.com',
        username: 'ivyc',
        name: 'Ivy Chen',
        minutesAfter: 30,
        role: 'peer',
      }),
    ]);
    expect(brief.members).toEqual([
      { userId: 'a', role: 'named', gapMinutes: 7, sharesDevice: true },
      { userId: 'b', role: 'named', gapMinutes: 7, sharesDevice: true },
      { userId: 'c', role: 'peer', gapMinutes: 23, sharesDevice: false },
    ]);
  });

  it('always returns a brief the shared schema accepts', () => {
    const brief = buildDetectionCaseBrief([]);
    expect(detectionCaseBriefSchema.safeParse(brief).success).toBe(true);
    expect(brief.conclusion).toBe('needs_review');
  });
});

describe('accountShape', () => {
  it.each([
    ['sunset42+k3x9qz7w2m@gmail.com', 'randomPlusTag', true],
    ['sunset42+news@gmail.com', 'randomPlusTag', false],
    ['a.b.c.d.e5@gmail.com', 'dottedGmail', true],
    ['john.smith@gmail.com', 'dottedGmail', false],
    ['a.b.c.d.e5@example.test', 'dottedGmail', false],
    ['hovibo1043@mailinator.com', 'disposableDomain', true],
    ['person@gmail.com', 'disposableDomain', false],
    ['me@shop.33mail.com', 'aliasDomain', true],
    ['me@duck.com', 'aliasDomain', false],
    ['name28af6a@gmail.com', 'generatedLocalPart', true],
    ['name1985@gmail.com', 'generatedLocalPart', false],
  ] as const)('%s -> %s is %s', (email, flag, expected) => {
    expect(accountShape(email, null)[flag]).toBe(expected);
  });

  it.each([
    ['asefsafgas', true],
    ['asfadsfasd', true],
    ['qwerqwer', true],
    ['dallas', false],
    ['jordanpark', false],
    ['qz', false],
    [null, false],
  ] as const)('username %s is keyboard mash: %s', (username, expected) => {
    expect(accountShape(null, username).keyboardMashUsername).toBe(expected);
  });
});

describe('maskEmail', () => {
  it('keeps the first two characters and the domain', () => {
    expect(maskEmail('Jordan.Park@School.Example.edu')).toBe('jo***@school.example.edu');
  });

  it('keeps one character of a short local part', () => {
    expect(maskEmail('ab@example.test')).toBe('a***@example.test');
  });

  it('is null without a valid address', () => {
    expect(maskEmail(null)).toBeNull();
    expect(maskEmail('not-an-email')).toBeNull();
  });
});
