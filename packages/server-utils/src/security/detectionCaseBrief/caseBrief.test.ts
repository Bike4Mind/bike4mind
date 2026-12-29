import { describe, expect, it } from 'vitest';
import {
  detectionCaseBriefSchema,
  isPartOfLargerCase,
  type AccountCampaignLink,
  type DetectionCaseBrief,
} from '@bike4mind/common';
import { accountShape, maskEmail } from './accountShape';
import { userService } from '@bike4mind/services';
import { isConsumerMailDomain } from '../accountLinkSignals';
import {
  buildDetectionCaseBrief,
  qualifyingAccounts,
  SAME_DEVICE_WINDOW_MINUTES,
  type CaseBriefAccountInput,
} from './caseBrief';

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
  status?: 'active' | 'suspended' | 'deleted';
  devices?: string[];
  ip?: string | null;
  asn?: number | null;
  hosting?: boolean | null;
  role?: 'named' | 'peer';
  suspendedForAbuse?: boolean;
};

function account(spec: Spec): CaseBriefAccountInput {
  return {
    account: {
      userId: spec.id,
      status: spec.status ?? 'active',
      maskedEmail: maskEmail(spec.email),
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
    campaign: {
      userId: spec.id,
      username: spec.username,
      mailDomain: isConsumerMailDomain(spec.email.split('@')[1]) ? null : userService.signupDomain(spec.email),
      throwawayDomain: userService.isDisposableEmail(spec.email),
      suspendedForAbuse: spec.suspendedForAbuse ?? false,
    },
  };
}

const setupMatches = (pairs: [string, string][]): AccountCampaignLink[] =>
  pairs.map(userIds => ({ userIds, relationships: ['lifecycle', 'mailDomain'] }));
const allPairs = (members: string[]) =>
  members.flatMap((left, index) => members.slice(index + 1).map((right): [string, string] => [left, right]));

const keys = (brief: DetectionCaseBrief) => brief.reasons.map(reason => reason.key);

/** Builds a brief where only the listed device keys are mainstream (seen on many networks). */
const build = (accounts: CaseBriefAccountInput[], commonDevices: readonly string[] = []) =>
  buildDetectionCaseBrief(accounts, { isCommonDevice: key => commonDevices.includes(key) });

describe('buildDetectionCaseBrief: reviewed abuse cases', () => {
  it('two accounts with random plus-tags on one device, 2 minutes apart', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'user_b',
        name: 'Person-B',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(brief.recommendedVerdict).toBe('confirmed_abuse');
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['a', 'b'] });
    expect(keys(brief)).toEqual(expect.arrayContaining(['shared_device', 'random_plus_tags', 'close_signups']));
    expect(keys(brief)).not.toContain('distinct_names');
    expect(brief.reasons.find(reason => reason.key === 'close_signups')?.text).toBe('Signed up 2 minutes apart');
  });

  it('a new dotted Gmail account on the device of a sibling that drained its grant', () => {
    const brief = build([
      account({
        id: 'old',
        email: 'user-c@example.test',
        username: 'user_c',
        name: 'Person-S',
        minutesAfter: 0,
        spent: 1831,
        devices: [DEVICE],
      }),
      account({
        id: 'new',
        email: 'x.y.z.w.v5@gmail.com',
        username: 'qz',
        name: 'Person-R',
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

  it('plus-tagged accounts with keyboard-mash usernames, 13 minutes apart', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-d+t7k2x9qw4z@gmail.com',
        username: 'asdfgsa1',
        name: 'Person-D Example',
        minutesAfter: 0,
        spent: 1043,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-e+m4r8v2kq9j@gmail.com',
        username: 'lkjhgas2',
        name: 'Person-E Example',
        minutesAfter: 13,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(keys(brief)).toEqual(expect.arrayContaining(['random_plus_tags', 'keyboard_mash_username']));
  });

  it('two generated addresses on a disposable domain, 4 minutes apart: block the domain', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'hovibo1043@mailinator.com',
        username: 'user_q',
        name: 'Person-Q',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'mevel98854@mailinator.com',
        username: 'user_t',
        name: 'Person-T',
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

  it('blocks a disposable domain for its active accounts only', () => {
    const disposable = (id: string, email: string, minutesAfter: number, status?: 'suspended' | 'deleted') =>
      account({ id, email, username: `user_${id}`, name: `Person-${id}`, minutesAfter, devices: [DEVICE], status });
    const brief = build([
      disposable('a', 'hovibo1043@mailinator.com', 0),
      disposable('b', 'mevel98854@mailinator.com', 4, 'suspended'),
      disposable('c', 'kawepo2210@mailinator.com', 6, 'deleted'),
    ]);
    expect(brief.recommendedAction).toEqual({ kind: 'block_domain', domain: 'mailinator.com', userIds: ['a'] });
  });

  it('recommends nothing for a disposable domain with no active account left', () => {
    const gone = (id: string, email: string, minutesAfter: number, status: 'suspended' | 'deleted') =>
      account({ id, email, username: `user_${id}`, name: `Person-${id}`, minutesAfter, devices: [DEVICE], status });
    const brief = build([
      gone('a', 'hovibo1043@mailinator.com', 0, 'suspended'),
      gone('b', 'mevel98854@mailinator.com', 4, 'deleted'),
    ]);
    expect(brief.recommendedAction).toEqual({ kind: 'none' });
  });

  it('suspends only the accounts that are still active', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
        status: 'suspended',
      }),
      account({
        id: 'b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'user_b',
        name: 'Person-B',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['b'] });
  });

  it('recommends no action when every device-linked account is already suspended', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
        status: 'suspended',
      }),
      account({
        id: 'b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'user_b',
        name: 'Person-B',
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
    const brief = build([
      account({
        id: 'a',
        email: 'user-f@school.example.test',
        username: 'user_f',
        name: 'Person-F Example',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-f@example.test',
        username: 'user_f2',
        name: 'Person-F Example',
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
    const brief = build([
      account({
        id: 'a',
        email: 'user-g@example.test',
        username: 'user_g',
        name: 'Person-G Example',
        minutesAfter: 0,
        spent: 60,
      }),
      account({
        id: 'b',
        email: 'user-g.work@example.test',
        username: 'user_g2',
        name: 'Person-G',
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
    const brief = build([
      account({ id: 'a', email: 'user-h@example.test', username: 'user_h', name: 'Person-H Example', minutesAfter: 0 }),
      account({ id: 'b', email: 'user-i@example.test', username: 'user_i', name: 'Person-I Example', minutesAfter: 1 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.recommendedVerdict).toBeNull();
    expect(brief.recommendedAction).toEqual({ kind: 'none' });
    expect(keys(brief)).toEqual(expect.arrayContaining(['distinct_names', 'little_spend']));
  });

  it('distinct names 3 minutes apart, one spent 715', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-h@example.test',
        username: 'user_h',
        name: 'Person-H Example',
        minutesAfter: 0,
        spent: 715,
      }),
      account({ id: 'b', email: 'user-i@example.test', username: 'user_i', name: 'Person-I Example', minutesAfter: 3 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toContain('significant_spend');
  });

  it('the same name, but the first account spent most of its grant and the second is unused', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-j@example.test',
        username: 'user_j',
        name: 'Person-J Example',
        minutesAfter: 0,
        spent: 1500,
      }),
      account({
        id: 'b',
        email: 'user-j2@example.test',
        username: 'user_j2',
        name: 'Person-J Example',
        minutesAfter: 9,
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toEqual(expect.arrayContaining(['same_name', 'significant_spend']));
  });

  it('an IP-only match on a national carrier, no shared device, 35 minutes apart, both spent', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-k@example.test',
        username: 'user_k',
        name: 'Person-K Example',
        minutesAfter: 0,
        spent: 400,
        devices: [DEVICE],
        ip: '192.0.2.10',
        asn: 64510,
      }),
      account({
        id: 'b',
        email: 'user-l@example.test',
        username: 'user_l',
        name: 'Person-L Example',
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
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'asdfgsa1',
        name: 'Person-A',
        minutesAfter: 0,
      }),
      account({
        id: 'b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'lkjhgas2',
        name: 'Person-B',
        minutesAfter: 2,
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toContain('shared_carrier_network');
  });

  it('labels an unknown or hosting network as a network-only match', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-h@example.test',
        username: 'user_h',
        name: 'Person-H Example',
        minutesAfter: 0,
        hosting: null,
      }),
      account({
        id: 'b',
        email: 'user-i@example.test',
        username: 'user_i',
        name: 'Person-I Example',
        minutesAfter: 1,
        hosting: true,
      }),
    ]);
    expect(keys(brief)[0]).toBe('ip_only_match');
  });

  it('disposable domains without a shared device still need a look', () => {
    const brief = build([
      account({ id: 'a', email: 'hovibo1043@mailinator.com', username: 'user_q', name: 'Person-Q', minutesAfter: 0 }),
      account({ id: 'b', email: 'mevel98854@mailinator.com', username: 'user_t', name: 'Person-T', minutesAfter: 4 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('colleagues on one company domain sharing a device, with no markers, are not abuse', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-o@company.example.test',
        username: 'user_o',
        name: 'Person-O Example',
        minutesAfter: 0,
        spent: 300,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-p@company.example.test',
        username: 'user_p',
        name: 'Person-P Example',
        minutesAfter: 20,
        spent: 250,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.headline).toBe('Same device, but no farming markers');
  });

  it('a single shape marker on one device-linked account is not enough', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-i@example.test',
        username: 'user_i',
        name: 'Person-I Example',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.headline).toBe('Same device, but the markers fall short of abuse');
  });

  it('a marked new account is not abuse when the sibling spent little of its grant', () => {
    const brief = build([
      account({
        id: 'old',
        email: 'user-c@example.test',
        username: 'user_c',
        name: 'Person-S',
        minutesAfter: 0,
        spent: 300,
        devices: [DEVICE],
      }),
      account({
        id: 'new',
        email: 'x.y.z.w.v5@gmail.com',
        username: 'qz',
        name: 'Person-R',
        minutesAfter: 600,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('a balance of 0 with no usage spend counts as no spend, and never as a drained grant', () => {
    const brief = build([
      account({
        id: 'old',
        email: 'user-c@example.test',
        username: 'user_c',
        name: 'Person-S',
        minutesAfter: 0,
        spent: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'new',
        email: 'x.y.z.w.v5@gmail.com',
        username: 'qz',
        name: 'Person-R',
        minutesAfter: 5,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).not.toContain('sibling_drained_grant');
    expect(keys(brief)).toContain('little_spend');
  });

  it('the same name does not clear accounts that carry farming markers', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
      }),
      account({ id: 'b', email: 'user-a@example.test', username: 'user_a2', name: 'Person-A', minutesAfter: 2 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('without a known grant, any spend is not little spend', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-f@school.example.test',
        username: 'user_f',
        name: 'Person-F Example',
        minutesAfter: 0,
        grant: null,
        spent: 5,
      }),
      account({
        id: 'b',
        email: 'user-f@example.test',
        username: 'user_f2',
        name: 'Person-F Example',
        minutesAfter: 1,
        grant: null,
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
  });

  it('a school burst on a common managed laptop, one student on an alias address, needs a look', () => {
    const LAPTOP = '1366x768|1|Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) Chrome/131.0.0.0 Safari/537.36';
    const brief = build(
      [
        account({
          id: 's1',
          email: 'student1@shop.33mail.com',
          username: 'student1',
          name: 'Person-U',
          minutesAfter: 0,
          devices: [LAPTOP],
        }),
        account({
          id: 's2',
          email: 'student2@school.example.test',
          username: 'student2',
          name: 'Person-V',
          minutesAfter: 1,
          devices: [LAPTOP],
        }),
        account({
          id: 's3',
          email: 'student3@school.example.test',
          username: 'student3',
          name: 'Person-W',
          minutesAfter: 2,
          devices: [LAPTOP],
        }),
      ],
      [LAPTOP]
    );
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.recommendedAction).toEqual({ kind: 'none' });
    expect(keys(brief)).toEqual(expect.arrayContaining(['common_device', 'alias_domain']));
    expect(keys(brief)).not.toContain('shared_device');
    expect(brief.members.every(member => !member.sharesDevice)).toBe(true);
  });

  it('leaves a name match out of the reasons of an abuse brief', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A One',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'user_b',
        name: 'Person-A Two',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(keys(brief)).not.toContain('same_first_name');
    expect(keys(brief)).not.toContain('same_name');
  });

  it('keeps a name match as context when the brief needs review', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a@example.test',
        username: 'user_a',
        name: 'Person-A One',
        minutesAfter: 0,
        spent: 1500,
      }),
      account({ id: 'b', email: 'user-b@example.test', username: 'user_b', name: 'Person-A Two', minutesAfter: 2 }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toContain('same_first_name');
  });

  it('recommends suspending only the linked accounts with a marker or a drained grant', () => {
    const brief = build([
      account({
        id: 'alias',
        email: 'user-a@shop.33mail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'drained',
        email: 'user-b@example.test',
        username: 'user_b',
        name: 'Person-B',
        minutesAfter: 2,
        spent: 1500,
        devices: [DEVICE],
      }),
      account({
        id: 'plain',
        email: 'user-c@example.test',
        username: 'user_c',
        name: 'Person-C',
        minutesAfter: 90,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['alias', 'drained'] });
    expect(brief.members.find(member => member.userId === 'plain')?.sharesDevice).toBe(true);
  });

  it('generated local parts on two accounts sharing an uncommon device are abuse', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user28af6a@example.test',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user91bc3e@example.test',
        username: 'user_b',
        name: 'Person-B',
        minutesAfter: 3,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('likely_abuse');
    expect(keys(brief)).toContain('generated_local_part');
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['a', 'b'] });
  });

  it('generated local parts on a common device alone are not abuse', () => {
    const brief = build(
      [
        account({
          id: 'a',
          email: 'user28af6a@example.test',
          username: 'user_a',
          name: 'Person-A',
          minutesAfter: 0,
          devices: [DEVICE],
        }),
        account({
          id: 'b',
          email: 'user91bc3e@example.test',
          username: 'user_b',
          name: 'Person-B',
          minutesAfter: 3,
          devices: [DEVICE],
        }),
      ],
      [DEVICE]
    );
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.headline).toBe('Common device model only, no distinctive shared device');
  });

  it('a single account always needs a look', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'hovibo1043@mailinator.com',
        username: 'user_q',
        name: 'Person-Q',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
    ]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toEqual(expect.arrayContaining(['single_account', 'disposable_domain']));
  });

  it('reports each member with its gap and device link', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-h@example.test',
        username: 'user_h',
        name: 'Person-H Example',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-i@example.test',
        username: 'user_i',
        name: 'Person-I Example',
        minutesAfter: 7,
        devices: [DEVICE],
      }),
      account({
        id: 'c',
        email: 'user-m@example.test',
        username: 'user_m',
        name: 'Person-M Example',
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
    const brief = build([]);
    expect(detectionCaseBriefSchema.safeParse(brief).success).toBe(true);
    expect(brief.conclusion).toBe('needs_review');
  });
});

describe('buildDetectionCaseBrief: active accounts left out of the action', () => {
  const exclusions = (brief: DetectionCaseBrief) =>
    brief.conclusion === 'likely_abuse' ? brief.excludedFromAction : undefined;

  /** A case where two marked accounts share the device and the rest of the case shows each exclusion. */
  const mixedCase = () =>
    build([
      account({
        id: 'marked-a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'marked-b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'user_b',
        name: 'Person-B',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
      account({
        id: 'plain-on-device',
        email: 'person.c@gmail.com',
        username: 'person_c',
        name: 'Person-C',
        minutesAfter: 90,
        devices: [DEVICE],
      }),
      account({
        id: 'marked-off-device',
        email: 'user-d+w7n4rq2z9k@gmail.com',
        username: 'user_d',
        name: 'Person-D',
        minutesAfter: 5,
        devices: [OTHER_DEVICE],
        role: 'peer',
      }),
      account({
        id: 'suspended-on-device',
        email: 'person.e@gmail.com',
        username: 'person_e',
        name: 'Person-E',
        minutesAfter: 95,
        devices: [DEVICE],
        status: 'suspended',
      }),
    ]);

  it('lists every active account the suspend action leaves out, with the reason', () => {
    const brief = mixedCase();
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['marked-a', 'marked-b'] });
    expect(exclusions(brief)).toEqual([
      { userId: 'plain-on-device', reason: 'no_own_evidence' },
      { userId: 'marked-off-device', reason: 'not_device_linked' },
    ]);
  });

  it('covers every active account between the action and the exclusions, and never lists an inactive one', () => {
    const brief = mixedCase();
    if (brief.conclusion !== 'likely_abuse' || brief.recommendedAction.kind === 'none') {
      throw new Error('expected a likely-abuse brief with an account action');
    }
    const covered = [...brief.recommendedAction.userIds, ...brief.excludedFromAction.map(entry => entry.userId)];
    expect(covered.sort()).toEqual(['marked-a', 'marked-b', 'marked-off-device', 'plain-on-device']);
  });

  it('counts a drained grant as evidence of its own', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
      }),
      account({
        id: 'b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'user_b',
        name: 'Person-B',
        minutesAfter: 2,
        devices: [DEVICE],
      }),
      account({
        id: 'drained',
        email: 'person.c@gmail.com',
        username: 'person_c',
        name: 'Person-C',
        minutesAfter: 4,
        devices: [DEVICE],
        spent: 1500,
      }),
    ]);
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['a', 'b', 'drained'] });
    expect(exclusions(brief)).toEqual([]);
  });

  it('lists an off-device active account left out of a domain block', () => {
    const brief = build([
      account({ id: 'a', email: 'a1@mailinator.com', username: 'a1', name: 'A', minutesAfter: 0, devices: [DEVICE] }),
      account({ id: 'b', email: 'b2@mailinator.com', username: 'b2', name: 'B', minutesAfter: 2, devices: [DEVICE] }),
      account({
        id: 'peer',
        email: 'c3@mailinator.com',
        username: 'c3',
        name: 'C',
        minutesAfter: 3,
        role: 'peer',
      }),
    ]);
    expect(brief.recommendedAction).toEqual({ kind: 'block_domain', domain: 'mailinator.com', userIds: ['a', 'b'] });
    expect(exclusions(brief)).toEqual([{ userId: 'peer', reason: 'not_device_linked' }]);
  });

  it('lists the active accounts when the recommendation names none to act on', () => {
    const brief = build([
      account({
        id: 'a',
        email: 'user-a+k3x9qz7w2m@gmail.com',
        username: 'user_a',
        name: 'Person-A',
        minutesAfter: 0,
        devices: [DEVICE],
        status: 'suspended',
      }),
      account({
        id: 'b',
        email: 'user-b+p8d2mv5t1x@gmail.com',
        username: 'user_b',
        name: 'Person-B',
        minutesAfter: 2,
        devices: [DEVICE],
        status: 'suspended',
      }),
      account({
        id: 'peer',
        email: 'person.c@gmail.com',
        username: 'person_c',
        name: 'Person-C',
        minutesAfter: 3,
        role: 'peer',
      }),
    ]);
    expect(brief.recommendedAction).toEqual({ kind: 'none' });
    expect(exclusions(brief)).toEqual([{ userId: 'peer', reason: 'not_device_linked' }]);
  });
});

describe('accountShape', () => {
  it.each([
    ['user-a+k3x9qz7w2m@gmail.com', 'randomPlusTag', true],
    ['user-a+news@gmail.com', 'randomPlusTag', false],
    ['x.y.z.w.v5@gmail.com', 'dottedGmail', true],
    ['user.a@gmail.com', 'dottedGmail', false],
    ['x.y.z.w.v5@example.test', 'dottedGmail', false],
    ['hovibo1043@mailinator.com', 'disposableDomain', true],
    ['user-n@example.test', 'disposableDomain', false],
    ['me@shop.33mail.com', 'aliasDomain', true],
    ['me@duck.com', 'aliasDomain', false],
    ['user28af6a@example.test', 'generatedLocalPart', true],
    ['user1985@example.test', 'generatedLocalPart', false],
  ] as const)('%s -> %s is %s', (email, flag, expected) => {
    expect(accountShape(email, null)[flag]).toBe(expected);
  });

  it.each([
    ['asdfgsa1', true],
    ['lkjhgas2', true],
    ['qwert99', true],
    ['xxpoiuyxx', true],
    ['zxcvb', true],
    ['qwerqwer', false],
    ['robertwu', false],
    ['peterpiper', false],
    ['typewriter', false],
    ['etiquette', false],
    ['tylerporter', false],
    ['quietwriter', false],
    ['rupertyoung', false],
    ['qz', false],
    [null, false],
  ] as const)('username %s is keyboard mash: %s', (username, expected) => {
    expect(accountShape(null, username).keyboardMashUsername).toBe(expected);
  });
});

describe('buildDetectionCaseBrief: throwaway domain route', () => {
  const NAMES = ['Ada Stone', 'Ben Marsh', 'Cleo Park', 'Dev Rao', 'Eli Frost', 'Fay Moss'];
  /** Accounts on one domain, on separate devices and networks, a minute apart. */
  const group = (
    count: number,
    { domain = 'mailinator.com', username = (index: number) => `drift${4100 + index * 37}`, ...rest } = {} as {
      domain?: string;
      username?: (index: number) => string;
    } & Partial<Omit<Spec, 'username'>>
  ) =>
    Array.from({ length: count }, (_, index) =>
      account({
        id: `g${index}`,
        email: `person${String.fromCharCode(97 + index)}@${domain}`,
        username: username(index),
        name: NAMES[index % NAMES.length],
        minutesAfter: index,
        devices: [`device-${index}`],
        ip: `198.51.100.${index}`,
        ...rest,
      })
    );
  const plainName = (index: number) => NAMES[index].replace(' ', '.');
  const ids = (inputs: CaseBriefAccountInput[]) => inputs.map(input => input.account.userId);

  it('a patterned group on one throwaway domain is abuse, and every active account is suspended', () => {
    const active = group(6);
    const suspended = [
      account({
        id: 's1',
        email: 'persony@mailinator.com',
        username: 'drift9001',
        name: 'Gus Hale',
        minutesAfter: 6,
        status: 'suspended',
        suspendedForAbuse: true,
      }),
    ];
    const brief = build([...active, ...suspended]);

    expect(brief.conclusion).toBe('likely_abuse');
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ids(active) });
    expect(brief.conclusion === 'likely_abuse' && brief.excludedFromAction).toEqual([]);
    expect(brief.headline).toBe(
      '7 accounts on one throwaway domain (mailinator.com); 7 usernames follow the same pattern'
    );
    expect(brief.reasons.slice(0, 4).map(reason => reason.text)).toEqual([
      '7 accounts on one throwaway domain (mailinator.com)',
      '7 usernames follow the same pattern',
      '1 account in this group is already suspended for abuse',
      'Signed up 1 minute apart',
    ]);
    expect(keys(brief)).not.toContain('disposable_domain');
  });

  it('five colleagues on one company domain signing up within minutes are not abuse, even with patterned ids', () => {
    for (const username of [plainName, (index: number) => `emp${1001 + index}`]) {
      const brief = build(group(5, { domain: 'acme-tools.example', username }));
      expect(brief.conclusion).toBe('needs_review');
      expect(keys(brief)).not.toContain('throwaway_domain_group');
    }
  });

  it('a company domain with a member suspended for abuse and matching setup steps still needs a look', () => {
    const colleagues = group(5, { domain: 'acme-tools.example', suspendedForAbuse: true });
    const brief = buildDetectionCaseBrief(colleagues, {
      isCommonDevice: () => false,
      links: setupMatches(allPairs(ids(colleagues))),
    });
    expect(brief.conclusion).toBe('needs_review');
    expect(brief.reasons.map(reason => reason.text)).toContain(
      '5 accounts in this group are already suspended for abuse'
    );
  });

  it('a throwaway domain with nothing beside it needs a look, and keeps the name line', () => {
    const brief = build(group(4, { username: plainName }));
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toEqual(expect.arrayContaining(['throwaway_domain_group', 'distinct_names']));
  });

  it('two patterned accounts on a throwaway domain are too few', () => {
    expect(build(group(2)).conclusion).toBe('needs_review');
  });

  describe('matching setup steps', () => {
    const accounts = group(4, { username: plainName });
    const withSetup = (pairs: [string, string][]) =>
      buildDetectionCaseBrief(accounts, { isCommonDevice: () => false, links: setupMatches(pairs) });

    it('qualify when three accounts on the domain all matched each other, and count only those', () => {
      const brief = withSetup(allPairs(['g0', 'g1', 'g2']));
      expect(brief.conclusion).toBe('likely_abuse');
      expect(brief.reasons.find(reason => reason.key === 'matching_setup_steps')?.text).toBe(
        '3 accounts ran the same setup steps at matching times'
      );
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ids(accounts) });
    });

    it.each<[string, [string, string][]]>([
      [
        'two separate pairs',
        [
          ['g0', 'g1'],
          ['g2', 'g3'],
        ],
      ],
      [
        'a chain',
        [
          ['g0', 'g1'],
          ['g1', 'g2'],
          ['g2', 'g3'],
        ],
      ],
      ['a group with a member off the domain', allPairs(['g0', 'g1', 'elsewhere'])],
      ['no recorded links', []],
    ])('do not qualify on %s', (_label, pairs) => {
      const brief = withSetup(pairs);
      expect(brief.conclusion).toBe('needs_review');
      expect(keys(brief)).not.toContain('matching_setup_steps');
    });

    it('do not add up across throwaway domains', () => {
      const other = group(4, { username: plainName, domain: 'yopmail.com' }).map(input => ({
        ...input,
        account: { ...input.account, userId: `h${input.account.userId}` },
        campaign: input.campaign && { ...input.campaign, userId: `h${input.account.userId}` },
      }));
      const brief = buildDetectionCaseBrief([...accounts, ...other], {
        isCommonDevice: () => false,
        links: setupMatches([...allPairs(['g0', 'g1', 'g2']), ...allPairs(['hg0', 'hg1', 'hg2', 'hg3'])]),
      });
      expect(brief.reasons.find(reason => reason.key === 'matching_setup_steps')?.text).toBe(
        '4 accounts ran the same setup steps at matching times'
      );
    });
  });

  it('a pattern or suspension held by accounts off the domain does not reach the ones on it', () => {
    const onDomain = group(3, { username: plainName });
    const elsewhere = [0, 1, 2].map(index =>
      account({
        id: `e${index}`,
        email: `other${index}@gmail.com`,
        username: `drift${700 + index}`,
        name: NAMES[index],
        minutesAfter: 10 + index,
        suspendedForAbuse: index === 0,
        status: index === 0 ? 'suspended' : 'active',
      })
    );
    const brief = build([...onDomain, ...elsewhere]);
    expect(brief.conclusion).toBe('needs_review');
    expect(keys(brief)).toContain('username_pattern');
    expect(keys(brief)).not.toContain('distinct_names');
  });

  it('lists an active account off the domain with its own reason', () => {
    const outsider = account({
      id: 'x',
      email: 'someone@gmail.com',
      username: 'someone',
      name: 'Some One',
      minutesAfter: 3,
    });
    const brief = build([...group(3), outsider]);
    expect(brief.conclusion === 'likely_abuse' && brief.excludedFromAction).toEqual([
      { userId: 'x', reason: 'not_on_throwaway_domain' },
    ]);
  });

  it('keeps the domain block when a shared device covers some or all of the accounts', () => {
    const shared = group(3, { devices: [DEVICE] });
    expect(build(shared).recommendedAction).toEqual({
      kind: 'block_domain',
      domain: 'mailinator.com',
      userIds: ids(shared),
    });
    const partly = [...shared.slice(0, 2), ...group(3).slice(2)];
    expect(build(partly).recommendedAction).toEqual({
      kind: 'block_domain',
      domain: 'mailinator.com',
      userIds: ids(partly),
    });
  });

  it('never calls a group legitimate while a member is suspended for abuse', () => {
    const accounts = ['one', 'two'].map((id, index) =>
      account({
        id,
        email: `jo.${id}@gmail.com`,
        username: `Jo ${id}`,
        name: 'Jo Field',
        minutesAfter: index,
        status: index === 0 ? 'suspended' : 'active',
        suspendedForAbuse: index === 0,
      })
    );
    expect(build(accounts).conclusion).toBe('needs_review');
  });
});

describe('maskEmail', () => {
  it('keeps the first two characters and the domain', () => {
    expect(maskEmail('User.Ab@School.Example.Test')).toBe('us***@school.example.test');
  });

  it('keeps one character of a short local part', () => {
    expect(maskEmail('ab@example.test')).toBe('a***@example.test');
  });

  it('is null without a valid address', () => {
    expect(maskEmail(null)).toBeNull();
    expect(maskEmail('not-an-email')).toBeNull();
  });
});

describe('buildDetectionCaseBrief: throwaway route scope', () => {
  const member = (id: string, email: string, username: string, minutesAfter: number, extra: Partial<Spec> = {}) =>
    account({ id, email, username, name: `Person-${id}`, minutesAfter, ...extra });
  const series = (domain: string, prefix: string, extra: Partial<Spec> = {}) =>
    [4107, 4418, 4729].map((suffix, i) =>
      member(`${prefix}${i}`, `box-${prefix}-${i}@${domain}`, `${prefix}${suffix}`, i, extra)
    );

  it('suspends instead when the accounts to cover are on different domains', () => {
    const device = [0, 1].map(i =>
      member(`d${i}`, `box-d-${i}@yopmail.com`, `person_${'xy'[i]}`, i, { devices: [DEVICE] })
    );
    const brief = build([...device, ...series('mailinator.com', 'drift')]);
    expect(brief.recommendedAction).toEqual({
      kind: 'suspend',
      userIds: ['d0', 'd1', 'drift0', 'drift1', 'drift2'],
    });
  });

  it('says why accounts on a second throwaway domain with nothing else in common are left out', () => {
    const others = ['maple', 'orchid', 'willow'].map((username, i) =>
      member(`o${i}`, `box-o-${i}@yopmail.com`, username, i)
    );
    const outsider = member('x', 'person-x@company.test', 'person_x', 5);
    const brief = build([...series('mailinator.com', 'drift'), ...others, outsider]);
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['drift0', 'drift1', 'drift2'] });
    expect(brief.conclusion === 'likely_abuse' && brief.excludedFromAction).toEqual([
      ...['o0', 'o1', 'o2'].map(userId => ({ userId, reason: 'throwaway_domain_only' })),
      { userId: 'x', reason: 'not_on_throwaway_domain' },
    ]);
    expect(brief.headline).toBe(
      '3 accounts on one throwaway domain (mailinator.com); 3 usernames follow the same pattern'
    );
  });

  it('names only evidence of the throwaway accounts in the headline', () => {
    const onDomain = ['maple', 'orchid', 'willow'].map((username, i) =>
      member(`o${i}`, `box-o-${i}@mailinator.com`, username, i, { suspendedForAbuse: i === 0 })
    );
    const brief = build([...onDomain, ...series('company.test', 'drift')]);
    expect(brief.headline).toBe(
      '3 accounts on one throwaway domain (mailinator.com); 1 account in this group is already suspended for abuse'
    );
  });
});

describe('buildDetectionCaseBrief: campaign routes', () => {
  const HEX_SUFFIXES = ['7f3a9c1e', 'b2d84e6f', '91c5f0a7', '3e8b6d2c', 'a45c71f9'];
  const NAMES = ['Ada Stone', 'Ben Marsh', 'Cleo Park', 'Dev Rao', 'Eli Frost'];
  const plainNames = ['ada.stone', 'ben.marsh', 'cleo.park', 'dev.rao', 'eli.frost'];
  /** Unmarked accounts on separate devices and networks, a minute apart. */
  const people = (count: number, over: (index: number) => Partial<Spec> = () => ({})) =>
    Array.from({ length: count }, (_, index) =>
      account({
        id: `p${index}`,
        email: `${plainNames[index]}@gmail.com`,
        username: plainNames[index],
        name: NAMES[index],
        minutesAfter: index,
        devices: [`device-${index}`],
        ip: `198.51.100.${index}`,
        ...over(index),
      })
    );
  const text = (brief: DetectionCaseBrief, key: string) => brief.reasons.find(reason => reason.key === key)?.text;

  describe('random username series', () => {
    it('is abuse on any mail domain, and suspends only the active accounts in the series', () => {
      const brief = build([
        ...people(4, index => ({
          username: `maple${HEX_SUFFIXES[index]}`,
          status: index === 0 ? 'suspended' : 'active',
        })),
        account({ id: 'other', email: 'fay@gmail.com', username: 'fay.moss', name: 'Fay Moss', minutesAfter: 9 }),
      ]);
      expect(brief.conclusion).toBe('likely_abuse');
      expect(brief.headline).toBe('4 usernames follow the same pattern');
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p1', 'p2', 'p3'] });
      expect(brief.conclusion === 'likely_abuse' && brief.excludedFromAction).toEqual([
        { userId: 'other', reason: 'not_in_qualifying_group' },
      ]);
    });

    it.each([
      ['colleagues with numbered usernames', (index: number) => `student${String(index + 1).padStart(3, '0')}`],
      ['long numbered usernames', (index: number) => `student${20260001 + index}`],
      ['usernames the product generates', (index: number) => `user-${HEX_SUFFIXES[index]}`],
      ['a name the product extends', (index: number) => `maple-${HEX_SUFFIXES[index].slice(0, 6)}`],
      ['a prefix with different names', (index: number) => `team-${plainNames[index]}`],
    ])('%s are not a series', (_label, username) => {
      expect(build(people(5, index => ({ username: username(index) }))).conclusion).not.toBe('likely_abuse');
    });

    it('counts the series, not everyone with some username pattern', () => {
      const numbered = Array.from({ length: 5 }, (_, index) =>
        account({
          id: `n${index}`,
          email: `pupil${index}@gmail.com`,
          username: `student00${index + 1}`,
          name: `Pupil ${index}`,
          minutesAfter: 20 + index,
        })
      );
      const brief = build([...people(3, index => ({ username: `maple${HEX_SUFFIXES[index]}` })), ...numbered]);
      expect(brief.headline).toBe('3 usernames follow the same pattern');
      expect(text(brief, 'username_pattern')).toBe('3 usernames follow the same pattern');
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0', 'p1', 'p2'] });
    });

    it('counts every series it recommends suspending', () => {
      const second = ['4d7a2f9b', '83ce5a1d', 'f62b9d4e'].map((suffix, index) =>
        account({
          id: `s${index}`,
          email: `other${index}@gmail.com`,
          username: `birch${suffix}`,
          name: `Other ${index}`,
          minutesAfter: 20 + index,
        })
      );
      const brief = build([...people(4, index => ({ username: `maple${HEX_SUFFIXES[index]}` })), ...second]);
      expect(brief.headline).toBe('7 usernames follow 2 patterns');
      expect(text(brief, 'username_pattern')).toBe('7 usernames follow 2 patterns');
      expect(brief.recommendedAction.kind === 'suspend' && brief.recommendedAction.userIds).toHaveLength(7);
    });

    it('two accounts are too few', () => {
      const brief = build(people(2, index => ({ username: `maple${HEX_SUFFIXES[index]}` })));
      expect(brief.conclusion).not.toBe('likely_abuse');
    });
  });

  describe('one personal alias subdomain', () => {
    it('three accounts on it are abuse', () => {
      const brief = build(people(3, index => ({ email: `${plainNames[index]}@river.33mail.com` })));
      expect(brief.conclusion).toBe('likely_abuse');
      expect(brief.headline).toBe('3 accounts on one personal alias domain (river.33mail.com)');
      expect(keys(brief)).not.toContain('alias_domain');
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0', 'p1', 'p2'] });
    });

    it.each([
      ['a relay everyone shares', () => 'simplelogin.com'],
      ['a different subdomain each', (index: number) => `person${index}.33mail.com`],
    ])('%s is not', (_label, domain) => {
      const brief = build(people(4, index => ({ email: `${plainNames[index]}@${domain(index)}` })));
      expect(brief.conclusion).not.toBe('likely_abuse');
    });
  });

  describe('three accounts on one device', () => {
    const onDevice = (minutes: number[]) =>
      people(minutes.length, index => ({ devices: [DEVICE], minutesAfter: minutes[index] }));

    it('signed up inside the window are abuse without any marker', () => {
      const brief = build(onDevice([0, 20, SAME_DEVICE_WINDOW_MINUTES]));
      expect(brief.conclusion).toBe('likely_abuse');
      expect(brief.headline).toBe('3 accounts signed in from the same device');
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0', 'p1', 'p2'] });
    });

    it('signed up over a longer time are not', () => {
      expect(build(onDevice([0, 20, SAME_DEVICE_WINDOW_MINUTES + 1])).conclusion).toBe('needs_review');
    });

    it('covers only the accounts in the run, not a later one on the device', () => {
      const brief = build(onDevice([0, 20, 40, 5000]));
      expect(brief.headline).toBe('3 accounts signed in from the same device');
      expect(brief.members.every(member => member.sharesDevice)).toBe(true);
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0', 'p1', 'p2'] });
    });

    it('a family of two on one device is not abuse', () => {
      expect(build(onDevice([0, 3])).conclusion).not.toBe('likely_abuse');
    });

    it('a common device model is not one device', () => {
      expect(build(onDevice([0, 1, 2, 3]), [DEVICE]).conclusion).not.toBe('likely_abuse');
    });

    it('two pairs on two devices are not three on one, and the line counts per device', () => {
      const brief = build(people(4, index => ({ devices: [index < 2 ? DEVICE : OTHER_DEVICE] })));
      expect(brief.conclusion).toBe('needs_review');
      expect(text(brief, 'shared_device')).toBe(
        '4 accounts share a device with another account here, at most 2 on one device'
      );
    });

    it('counts only the accounts that met the rule when another device is shared too', () => {
      const brief = build(people(5, index => ({ devices: [index < 3 ? DEVICE : OTHER_DEVICE] })));
      expect(brief.headline).toBe('3 accounts signed in from the same device');
      expect(text(brief, 'shared_device')).toBe(brief.headline);
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0', 'p1', 'p2'] });
    });

    it('counts across devices when more than one meets the rule', () => {
      const sixth = account({
        id: 'p5',
        email: 'fay.moss@gmail.com',
        username: 'fay.moss',
        name: 'Fay Moss',
        minutesAfter: 5,
        devices: [OTHER_DEVICE],
      });
      const brief = build([...people(5, index => ({ devices: [index < 3 ? DEVICE : OTHER_DEVICE] })), sixth]);
      expect(brief.headline).toBe('6 accounts share a device with another account here, at most 3 on one device');
      expect(brief.recommendedAction).toMatchObject({ userIds: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'] });
    });

    it('still counts every linked account when farming markers decide the case', () => {
      const marked = people(5, index => ({
        devices: [index < 3 ? DEVICE : OTHER_DEVICE],
        ...(index < 3 ? { email: `${plainNames[index]}@mailinator.com` } : {}),
      }));
      expect(text(build(marked), 'shared_device')).toBe(
        '5 accounts share a device with another account here, at most 3 on one device'
      );
    });
  });

  describe('part of a larger case', () => {
    const inherit = (accounts: CaseBriefAccountInput[]) =>
      buildDetectionCaseBrief(accounts, { isCommonDevice: () => false, largerCase: { accounts: 20 } });

    it('a single account inherits the conclusion, in the agreed words', () => {
      const brief = inherit(people(1));
      expect(brief.conclusion).toBe('likely_abuse');
      expect(brief.headline).toBe('Part of a 20-account case');
      expect(brief.reasons.map(reason => reason.text)).toEqual([
        'This account is in a 20-account case that reads as likely abuse',
        'Little spend: 0 credits in total over 30 days',
      ]);
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0'] });
      expect(isPartOfLargerCase(brief)).toBe(true);
    });

    it('covers only the active accounts the detection names, never a peer', () => {
      const brief = inherit(
        people(3, index => ({ role: index === 2 ? 'peer' : 'named', status: index === 1 ? 'suspended' : 'active' }))
      );
      expect(text(brief, 'part_of_larger_case')).toBe(
        'These accounts are in a 20-account case that reads as likely abuse'
      );
      expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0'] });
      expect(brief.conclusion === 'likely_abuse' && brief.excludedFromAction).toEqual([
        { userId: 'p2', reason: 'not_in_qualifying_group' },
      ]);
    });

    it('a case with evidence of its own stands on it, so it is still counted', () => {
      const brief = inherit(people(3, index => ({ username: `maple${HEX_SUFFIXES[index]}` })));
      expect(brief.headline).toBe('3 usernames follow the same pattern');
      expect(isPartOfLargerCase(brief)).toBe(false);
    });
  });

  it.each([
    ['a username series', (index: number): Partial<Spec> => ({ username: `maple${HEX_SUFFIXES[index]}` })],
    ['an alias subdomain', (index: number): Partial<Spec> => ({ email: `${plainNames[index]}@river.33mail.com` })],
    ['one device', (): Partial<Spec> => ({ devices: [DEVICE] })],
  ])('%s held only by signup neighbours says nothing about the named account', (_label, over) => {
    const named = account({ id: 'x', email: 'fay@gmail.com', username: 'fay.moss', name: 'Fay Moss', minutesAfter: 9 });
    const neighbours = people(3, index => ({ ...over(index), role: 'peer' }));
    expect(build([named, ...neighbours]).conclusion).not.toBe('likely_abuse');
    expect(build([named, ...people(3, over)]).conclusion).toBe('likely_abuse');
  });

  it.each([
    [
      'username series',
      (index: number): Partial<Spec> => ({ username: `maple${HEX_SUFFIXES[index]}` }),
      (index: number): Partial<Spec> => ({ username: `birch${['4d7a2f9b', '83ce5a1d', 'f62b9d4e'][index]}` }),
      '3 usernames follow the same pattern',
    ],
    [
      'alias domains',
      (index: number): Partial<Spec> => ({ email: `${plainNames[index]}@river.33mail.com` }),
      (index: number): Partial<Spec> => ({ email: `other${index}@brook.33mail.com` }),
      '3 accounts on one personal alias domain (river.33mail.com)',
    ],
    [
      'devices',
      (): Partial<Spec> => ({ devices: [DEVICE] }),
      (): Partial<Spec> => ({ devices: [OTHER_DEVICE] }),
      '3 accounts signed in from the same device',
    ],
  ])('of two %s, only the one holding a named account counts', (_label, over, otherOver, headline) => {
    const withNamed = people(3, index => ({ ...over(index), role: index === 0 ? 'named' : 'peer' }));
    const neighbours = Array.from({ length: 3 }, (_, index) =>
      account({
        id: `n${index}`,
        email: `other${index}@gmail.com`,
        username: `other.${NAMES[index]}`,
        name: `Other ${NAMES[index]}`,
        minutesAfter: 5 + index,
        role: 'peer',
        ...otherOver(index),
      })
    );

    const brief = build([...withNamed, ...neighbours]);

    expect(brief.headline).toBe(headline);
    expect(brief.recommendedAction).toEqual({ kind: 'suspend', userIds: ['p0', 'p1', 'p2'] });
    expect(brief.conclusion === 'likely_abuse' && brief.excludedFromAction.map(({ userId }) => userId)).toEqual([
      'n0',
      'n1',
      'n2',
    ]);
  });

  it('qualifyingAccounts names only the accounts that met a route', () => {
    const accounts = [
      ...people(3, index => ({ username: `maple${HEX_SUFFIXES[index]}` })),
      account({ id: 'other', email: 'fay@gmail.com', username: 'fay.moss', name: 'Fay Moss', minutesAfter: 9 }),
    ];
    const options = { isCommonDevice: () => false };
    expect([...qualifyingAccounts(accounts, options)]).toEqual(['p0', 'p1', 'p2']);
    expect(qualifyingAccounts(accounts.slice(1), options).size).toBe(0);
  });
});
