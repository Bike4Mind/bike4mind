import { describe, expect, it } from 'vitest';
import { ProductBrandFrontmatterSchema } from './brandFile';

const minimal = {
  name: 'Acme Notes',
  tagline: 'Notes that keep up',
  url: 'https://acme.example',
  audience: 'teams',
  tone: 'warm, brief',
  voice: { voiceId: 'voice_test_1' },
  colors: { primary: '#112233' },
  typography: { headline: 'Inter' },
  logo: 'assets/logo.png',
  run: { start: 'pnpm dev', url: 'http://localhost:3000' },
  login: { kind: 'none' as const },
  seed: { command: 'pnpm seed:demo' },
};

describe('ProductBrandFrontmatterSchema', () => {
  it('accepts a minimal Acme Notes brand file and fills defaults', () => {
    const result = ProductBrandFrontmatterSchema.parse(minimal);
    expect(result.features).toEqual([]);
    expect(result.neverSay).toEqual([]);
    expect(result.run.timeoutSec).toBe(120);
  });

  it('refuses a run.url that is not local', () => {
    const result = ProductBrandFrontmatterSchema.safeParse({
      ...minimal,
      run: { start: 'pnpm dev', url: 'http://acme.example:3000' },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.some(i => i.path.join('.') === 'run.url')).toBe(true);
  });

  it.each(['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000', 'http://app.localhost:3000'])(
    'accepts local run.url %s',
    url => {
      expect(ProductBrandFrontmatterSchema.safeParse({ ...minimal, run: { start: 'pnpm dev', url } }).success).toBe(
        true
      );
    }
  );

  it('refuses literal credentials: login names env vars only', () => {
    const result = ProductBrandFrontmatterSchema.safeParse({
      ...minimal,
      login: { kind: 'form', path: '/login', userEnv: 'demo@acme.example', passwordEnv: 'DEMO_PASSWORD' },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.some(i => i.path.join('.') === 'login.userEnv')).toBe(true);
  });

  it('accepts a form login that names env vars', () => {
    const result = ProductBrandFrontmatterSchema.safeParse({
      ...minimal,
      login: { kind: 'form', path: '/login', userEnv: 'DEMO_USER', passwordEnv: 'DEMO_PASSWORD' },
    });
    expect(result.success).toBe(true);
  });

  it('refuses multi-line commands', () => {
    const result = ProductBrandFrontmatterSchema.safeParse({
      ...minimal,
      seed: { command: 'pnpm seed\nrm -rf /' },
    });
    expect(result.success).toBe(false);
  });

  it('refuses unknown keys', () => {
    expect(ProductBrandFrontmatterSchema.safeParse({ ...minimal, password: 'x' }).success).toBe(false);
  });

  it.each(['../x.png', '/etc/x.png', 'a/../../x.png'])('refuses a logo path that escapes the repo: %s', logo => {
    expect(ProductBrandFrontmatterSchema.safeParse({ ...minimal, logo }).success).toBe(false);
  });

  it('requires typography and logo', () => {
    const { typography: _t, logo: _l, ...rest } = minimal;
    expect(ProductBrandFrontmatterSchema.safeParse(rest).success).toBe(false);
  });

  it('refuses a non-hex color', () => {
    expect(ProductBrandFrontmatterSchema.safeParse({ ...minimal, colors: { primary: 'red' } }).success).toBe(false);
  });

  it.each(['https://attacker.example/login', '//attacker.example/login', 'login', '/\\attacker.example'])(
    'refuses a login.path that can leave the run origin: %s',
    path => {
      const result = ProductBrandFrontmatterSchema.safeParse({
        ...minimal,
        login: { kind: 'form', path, userEnv: 'DEMO_USER', passwordEnv: 'DEMO_PASSWORD' },
      });
      expect(result.success).toBe(false);
    }
  );

  it.each(['//host', 'https://attacker.example/health', '/\\host'])(
    'refuses a run.readyPath that can leave the run origin: %s',
    readyPath => {
      expect(
        ProductBrandFrontmatterSchema.safeParse({
          ...minimal,
          run: { start: 'pnpm dev', url: 'http://localhost:3000', readyPath },
        }).success
      ).toBe(false);
    }
  );

  it('accepts same-origin paths for login.path and run.readyPath', () => {
    const result = ProductBrandFrontmatterSchema.safeParse({
      ...minimal,
      run: { start: 'pnpm dev', url: 'http://localhost:3000', readyPath: '/health' },
      login: { kind: 'form', path: '/login', userEnv: 'DEMO_USER', passwordEnv: 'DEMO_PASSWORD' },
    });
    expect(result.success).toBe(true);
  });

  it.each(['/\t/attacker.example/login', '/\n/attacker.example', '/\r/attacker.example', '/ x', '/a\u007f'])(
    'refuses control characters and spaces in a path (URL parsers strip tab/CR/LF): %j',
    path => {
      expect(
        ProductBrandFrontmatterSchema.safeParse({
          ...minimal,
          login: { kind: 'form', path, userEnv: 'DEMO_USER', passwordEnv: 'DEMO_PASSWORD' },
        }).success
      ).toBe(false);
      expect(
        ProductBrandFrontmatterSchema.safeParse({
          ...minimal,
          run: { start: 'pnpm dev', url: 'http://localhost:3000', readyPath: path },
        }).success
      ).toBe(false);
    }
  );

  describe('email-code login', () => {
    const emailCode = {
      kind: 'email-code' as const,
      path: '/login',
      emailEnv: 'MARKETING_DEMO_EMAIL',
      mailbox: { kind: 'mailpit' as const, url: 'http://localhost:8025' },
    };
    const parseLogin = (login: Record<string, unknown>) =>
      ProductBrandFrontmatterSchema.safeParse({ ...minimal, login });

    it('accepts a local mailpit mailbox and defaults codeLength to 6', () => {
      const result = parseLogin(emailCode);
      expect(result.success).toBe(true);
      expect(result.data?.login).toMatchObject({ kind: 'email-code', codeLength: 6 });
    });

    it.each(['http://127.0.0.1:8025', 'http://[::1]:8025', 'http://localhost:8025/mailpit/'])(
      'accepts local mailbox url %s',
      url => {
        expect(parseLogin({ ...emailCode, mailbox: { kind: 'mailpit', url } }).success).toBe(true);
      }
    );

    it.each([
      'http://mail.example.com:8025',
      'https://mail.example.com',
      'ftp://localhost:8025',
      'not a url',
      'http://mail.localhost:8025',
      'http://mail.test:8025',
      'http://0.0.0.0:8025',
    ])('refuses non-local or non-http mailbox url %s', url => {
      const result = parseLogin({ ...emailCode, mailbox: { kind: 'mailpit', url } });
      expect(result.success).toBe(false);
      expect(result.error?.issues.some(i => i.path.join('.') === 'login.mailbox.url')).toBe(true);
    });

    it('defaults codeWaitSec to 120 and accepts one the brand file sets', () => {
      expect(parseLogin(emailCode).data?.login).toMatchObject({ codeWaitSec: 120 });
      expect(parseLogin({ ...emailCode, codeWaitSec: 300 }).data?.login).toMatchObject({ codeWaitSec: 300 });
    });

    it.each([5, 601, 30.5, '60'])('refuses codeWaitSec %s', codeWaitSec => {
      const result = parseLogin({ ...emailCode, codeWaitSec });
      expect(result.success).toBe(false);
      expect(result.error?.issues.some(i => i.path.join('.') === 'login.codeWaitSec')).toBe(true);
    });

    it.each([3, 9, 6.5, '6'])('refuses codeLength %s', codeLength => {
      const result = parseLogin({ ...emailCode, codeLength });
      expect(result.success).toBe(false);
      expect(result.error?.issues.some(i => i.path.join('.') === 'login.codeLength')).toBe(true);
    });

    it('refuses a literal email in place of the variable name', () => {
      const result = parseLogin({ ...emailCode, emailEnv: 'demo@acme.example' });
      expect(result.success).toBe(false);
      expect(result.error?.issues.some(i => i.path.join('.') === 'login.emailEnv')).toBe(true);
    });

    it('refuses unknown keys on the login and the mailbox, and an unknown mailbox kind', () => {
      expect(parseLogin({ ...emailCode, codePattern: '\\d+' }).success).toBe(false);
      expect(parseLogin({ ...emailCode, mailbox: { ...emailCode.mailbox, token: 'x' } }).success).toBe(false);
      expect(parseLogin({ ...emailCode, mailbox: { kind: 'imap', url: 'http://localhost:8025' } }).success).toBe(false);
    });

    it('refuses a login path off the origin', () => {
      expect(parseLogin({ ...emailCode, path: '//evil.example.com/login' }).success).toBe(false);
    });
  });

  describe('music', () => {
    const parseMusic = (music: unknown) => ProductBrandFrontmatterSchema.safeParse({ ...minimal, music });

    it('is optional, so a brand file without it still parses and has no music', () => {
      expect(ProductBrandFrontmatterSchema.parse(minimal).music).toBeUndefined();
    });

    it('accepts a track beside the brand file', () => {
      expect(parseMusic({ file: 'music/bed.mp3' }).data?.music).toEqual({ file: 'music/bed.mp3' });
      expect(parseMusic({ file: 'Bed.WAV' }).success).toBe(true);
    });

    it('refuses a track outside the brand folder or that is not audio', () => {
      for (const file of ['../bed.mp3', '/Users/me/bed.mp3', 'C:\\bed.mp3', 'a/../../bed.mp3', 'bed.txt', '']) {
        expect(parseMusic({ file }).success).toBe(false);
      }
    });

    it('accepts a generated bed with or without a prompt', () => {
      expect(parseMusic({ generate: true }).data?.music).toEqual({ generate: true });
      expect(parseMusic({ generate: true, prompt: ' calm synth ' }).data?.music).toEqual({
        generate: true,
        prompt: 'calm synth',
      });
    });

    it('refuses generate: false, a blank prompt, both shapes at once and unknown keys', () => {
      expect(parseMusic({ generate: false }).success).toBe(false);
      expect(parseMusic({ generate: true, prompt: '  ' }).success).toBe(false);
      expect(parseMusic({ generate: true, file: 'bed.mp3' }).success).toBe(false);
      expect(parseMusic({ file: 'bed.mp3', gain: 0.5 }).success).toBe(false);
      expect(parseMusic({}).success).toBe(false);
    });
  });
});
