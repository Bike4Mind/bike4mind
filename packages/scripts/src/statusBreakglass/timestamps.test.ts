import { describe, expect, it } from 'vitest';
import { formatBoth, parseOperatorTime } from './timestamps';
import { iamUserNameFromArn, testActorFromEnv } from './identity';

const ACCOUNT_ID = '0'.repeat(12);
const ARN = ['arn', 'aws'].join(':');

const NOW = Date.parse('2026-03-01T14:05:00Z');

describe('parseOperatorTime', () => {
  it.each([
    ['now', NOW],
    ['NOW', NOW],
    ['2026-03-01T14:05:00Z', NOW],
    ['2026-03-01T22:05:00+08:00', NOW],
    ['2026-03-01T22:05:00+0800', NOW],
    ['2026-03-01T09:05-05:00', NOW],
    ['2026-03-01T14:05:00.900Z', NOW],
  ])('reads %s', (input, expected) => {
    expect(parseOperatorTime(input, NOW)).toBe(expected);
  });

  it.each([
    '2026-03-01T14:05:00',
    '2026-03-01',
    '1772373900',
    '',
    'yesterday',
    '2026-02-30T00:00:00Z',
    '2026-03-01T24:00:00Z',
    '2026-03-01T14:05:00+15:00',
    '2026-03-01T14:05:00+08:60',
  ])('refuses %j and names the accepted forms', input => {
    expect(() => parseOperatorTime(input, NOW)).toThrow(/'now', ISO 8601 with Z .* with an offset/);
  });

  it('gives the same instant whatever zone the shell is in', () => {
    const original = process.env.TZ;
    try {
      const results = ['America/New_York', 'Asia/Manila'].map(zone => {
        process.env.TZ = zone;
        return ['2026-03-01T22:05:00+08:00', '2026-03-01T14:05:00Z'].map(input => parseOperatorTime(input, NOW));
      });
      expect(results[0]).toEqual(results[1]);
      expect(results[0]).toEqual([NOW, NOW]);
    } finally {
      process.env.TZ = original;
    }
  });
});

describe('formatBoth', () => {
  it('prints UTC and the local reading', () => {
    expect(formatBoth(NOW, 'Asia/Manila')).toMatch(
      /^2026-03-01T14:05:00Z \(local: Mar 1, 2026, 10:05:00\s?PM GMT\+8\)$/
    );
  });
});

describe('iamUserNameFromArn', () => {
  it('takes the user name, path or not', () => {
    expect(iamUserNameFromArn(`${ARN}:iam::${ACCOUNT_ID}:user/alice`)).toBe('alice');
    expect(iamUserNameFromArn(`${ARN}:iam::${ACCOUNT_ID}:user/ops/bob.smith`)).toBe('bob.smith');
  });

  it('refuses role sessions and the root user', () => {
    expect(iamUserNameFromArn(`${ARN}:sts::${ACCOUNT_ID}:assumed-role/ops/alice`)).toBeNull();
    expect(iamUserNameFromArn(`${ARN}:iam::${ACCOUNT_ID}:root`)).toBeNull();
  });
});

describe('testActorFromEnv', () => {
  const actor = `${ARN}:iam::${ACCOUNT_ID}:user/alice`;

  it('accepts the test actor only when S3 goes to a loopback endpoint', () => {
    for (const endpoint of ['http://127.0.0.1:9000', 'http://localhost:19000']) {
      expect(testActorFromEnv({ STATUS_BREAKGLASS_TEST_ACTOR: actor, AWS_ENDPOINT_URL_S3: endpoint })).toEqual({
        actorId: actor,
        iamUserName: 'alice',
      });
    }
  });

  it('ignores the test actor for real or non-loopback endpoints', () => {
    for (const endpoint of [
      undefined,
      '',
      'https://s3.us-east-2.amazonaws.com',
      'http://minio.example.com:9000',
      'https://localhost:9000',
      'http://localhost.example.com:9000',
      'http://127.0.0.1:9000/path',
    ]) {
      expect(testActorFromEnv({ STATUS_BREAKGLASS_TEST_ACTOR: actor, AWS_ENDPOINT_URL_S3: endpoint })).toBeNull();
    }
    expect(testActorFromEnv({ AWS_ENDPOINT_URL_S3: 'http://127.0.0.1:9000' })).toBeNull();
  });
});
