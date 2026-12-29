import { describe, expect, it } from 'vitest';
import { createDiagnosticsRedactor, MAX_REDACTION_INPUT, requestRoute } from './redaction';

const mac = createDiagnosticsRedactor({ home: '/Users/jo', appRoots: ['/Applications/Bike4Mind.app'] });
const windows = createDiagnosticsRedactor({ home: 'C:\\Users\\Jo', appRoots: ['D:\\Apps\\Bike4Mind'] });

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl';

describe('createDiagnosticsRedactor', () => {
  it.each([
    ['home folder', 'could not start in /Users/jo/p', 'could not start in ~/p'],
    ['home folder alone', 'cannot read /Users/jo', 'cannot read ~'],
    ['home folder in another case', 'open /users/JO/p', 'open ~/p'],
    ['a sibling of the home folder', 'open /Users/joan/notes.txt', 'open notes.txt'],
    ['a dotted sibling', 'open /Users/jo.bak/notes.txt', 'open notes.txt'],
    ['home inside another path', 'open /Volumes/Backup/Users/jo/notes.txt', 'open notes.txt'],
    [
      'the app bundle',
      'in /Applications/Bike4Mind.app/Contents/main.js:3:4',
      'in /Applications/Bike4Mind.app/Contents/main.js:3:4',
    ],
    ['a sibling of the app bundle', 'in /Applications/Bike4Mind.app.old/main.js', 'in main.js'],
    ['another absolute path', 'open /srv/clients/acme/plan.docx failed', 'open plan.docx failed'],
    ['a folder path', 'cd /srv/clients/acme/ failed', 'cd acme failed'],
    ['a path with spaces', 'open /Volumes/My Drive/secret plans/plan.txt', 'open plan.txt'],
    ['a quoted path with spaces', "open '/Volumes/My Drive/secret plan.txt'", "open 'secret plan.txt'"],
    ['a quoted path with an apostrophe', "open '/srv/acme/Jo's plan.txt'", "open 'Jo's plan.txt'"],
    ['a quoted home path with spaces', 'open "/Users/jo/My Drive/plan.txt"', 'open "~/My Drive/plan.txt"'],
    ['a file URL', 'at file:///srv/acme/index%20page.js', 'at index page.js'],
    ['a file URL in the home folder', 'at file:///Users/jo/p/a.js', 'at ~/p/a.js'],
    ['a path after a colon', 'cwd:/srv/acme/site', 'cwd:site'],
    ['a UNC path', 'open \\\\fileserver\\clients\\acme\\plan.docx', 'open plan.docx'],
  ])('%s', (_label, input, expected) => {
    expect(mac(input)).toBe(expected);
  });

  it.each([
    ['home', 'open C:\\Users\\Jo\\p\\a.ts', 'open ~\\p\\a.ts'],
    ['home with forward slashes', 'open c:/users/jo/p/a.ts', 'open ~/p/a.ts'],
    ['home with escaped backslashes', 'open C:\\\\Users\\\\Jo\\\\p', 'open ~\\\\p'],
    ['a sibling of home', 'open C:\\Users\\Joan\\a.ts', 'open a.ts'],
    ['another drive', 'open E:\\clients\\acme\\plan.docx', 'open plan.docx'],
    ['another drive, forward slashes', 'open E:/clients/acme/plan.docx', 'open plan.docx'],
    ['a quoted path with spaces', 'open "E:\\My Drive\\secret plan.docx"', 'open "secret plan.docx"'],
    ['a long path prefix', 'open \\\\?\\C:\\Users\\Jo\\a.ts', 'open ~\\a.ts'],
    ['the app folder', 'in D:\\Apps\\Bike4Mind\\main.js', 'in D:\\Apps\\Bike4Mind\\main.js'],
  ])('Windows: %s', (_label, input, expected) => {
    expect(windows(input)).toBe(expected);
  });

  it.each([
    [
      'userinfo, query and hash',
      'GET https://u:p@app.example.com/api/files?token=abc#x failed',
      'GET https://app.example.com/api/files failed',
    ],
    [
      'ids',
      'https://app.example.com/api/sessions/65f1a2b3c4d5e6f708192a3b.',
      'https://app.example.com/api/sessions/:redacted.',
    ],
    ['a database URL', 'connect mongodb://root:hunter2@db.local:27017/prod', 'connect mongodb://db.local:27017/prod'],
    ['an API path', 'GET /api/sessions/65f1a2b3c4d5e6f708192a3b?q=hello failed', 'GET /api/sessions/:redacted failed'],
  ])('URL: %s', (_label, input, expected) => {
    expect(mac(input)).toBe(expected);
  });

  it.each([
    ['an authorization header', 'Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['a cookie header', 'Cookie: sid=abc123; theme=dark', 'abc123'],
    ['a bearer token', 'sent Bearer abc123def', 'abc123def'],
    ['a lower-case bearer token', 'sent bearer s3cret', 's3cret'],
    ['an sk- key', 'bad key sk-ant-api03-abcDEF123', 'abcDEF123'],
    ['an sk- key glued to punctuation', 'bad key (sk-proj-abcdef)', 'abcdef'],
    ['a GitHub token', 'remote ghp_abcdefghijklmnop refused', 'abcdefghijklmnop'],
    ['a JWT', `token was ${JWT}`, 'eyJ'],
    ['an environment pair', 'env OPENAI_API_KEY=hunter2 set', 'hunter2'],
    ['a lower-case pair', 'dbpass=hunter2', 'hunter2'],
    ['a quoted pair', 'NAME="two words" next', 'two words'],
    ['a named credential', 'OPENAI_API_KEY: hunter2', 'hunter2'],
    ['a data URI', 'bad image data:text/plain;base64,aGVsbG8=', 'aGVsbG8'],
    ['a JSON secret', '{"password":"hunter2"}', 'hunter2'],
    ['a long opaque run', `saw ${'Ab1'.repeat(20)}`, 'Ab1Ab1'],
  ])('secret: %s', (_label, input, secret) => {
    const output = mac(input);
    expect(output).not.toContain(secret);
    expect(output).toContain('[redacted]');
  });

  it('drops a failed command line and keeps what the command printed', () => {
    expect(mac('Command failed: git -C /srv/acme commit -m "ship the merger"\nfatal: not a git repository')).toBe(
      'Command failed fatal: not a git repository'
    );
    expect(mac('Command failed: claude -p "first line\nsecond line of a prompt"')).toBe('Command failed');
  });

  it('drops quoted text, which can be a title or content', () => {
    expect(mac('"Fire Bob" is running in /srv/acme')).toBe('"[redacted]" is running in acme');
    expect(mac('Unexpected token \'D\', "Dear dia"... is not valid JSON')).not.toContain('Dear');
    expect(mac('Could not open \u201cFire Bob\u201d')).not.toContain('Bob');
  });

  it('leaves ordinary prose alone', () => {
    const prose = "Couldn't start and/or stop: 1/2 done, try /pr again (ENOENT).";
    expect(mac(prose)).toBe(prose);
  });

  it('is one line of at most 200 characters, redacted before it is cut', () => {
    expect(mac('a\n  b\tc')).toBe('a b c');
    const text = mac(`${'x '.repeat(95)}Bearer abcdefghijklmnopqrstuvwxyz`);
    expect(text.length).toBeLessThanOrEqual(200);
    expect(text).not.toContain('abcdef');
  });

  it('drops a token cut in half by the input bound', () => {
    const lead = `Command failed: ${'y'.repeat(MAX_REDACTION_INPUT - 30)}\nerror: `;
    expect(mac(`${lead}sk-abcdefghijklmnopqrstuvwxyz`)).not.toContain('sk-');
  });

  it.each([
    ['slashes', '/'.repeat(500_000)],
    ['backslashes', '\\'.repeat(500_000)],
    ['path segments', '/a b c d'.repeat(60_000)],
    ['quotes', '"\'`/'.repeat(120_000)],
    ['scheme-like text', 'a.b+'.repeat(120_000)],
    ['pairs', 'A='.repeat(250_000)],
  ])('stays fast on hostile input: %s', (_label, input) => {
    const started = performance.now();
    mac(input);
    windows(input);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('requestRoute', () => {
  it('replaces ids, encoded names and long segments, and drops the origin and query', () => {
    expect(requestRoute('https://app.example.com/api/files/12/My%20Plan.docx?x=1')).toBe(
      '/api/files/:redacted/:redacted'
    );
    expect(requestRoute(`/api/reset/${'abcdefgh'.repeat(6)}`)).toBe('/api/reset/:redacted');
    expect(requestRoute('/api/users/jo@example.com')).toBe('/api/users/:redacted');
  });
});
