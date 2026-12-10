import { describe, expect, it } from 'vitest';
import { userNamesSite } from './siteNames';

describe('userNamesSite', () => {
  it.each([
    [['check my GitHub PR'], 'https://github.com'],
    [['open https://github.com/org/repo/pull/1'], 'https://github.com'],
    [['look at www.github.com'], 'https://github.com'],
    [['is the inbox on Gmail clean?'], 'https://mail.google.com'],
    [['read mail.example.com please'], 'https://mail.example.com'],
    [['see app.slack.com'], 'https://app.slack.com'],
  ])('counts %j as naming %s', (texts, origin) => {
    expect(userNamesSite(texts, origin)).toBe(true);
  });

  it.each([
    [['hello'], 'https://github.com'],
    [['my address is me@github.com'], 'https://github.com'],
    [['githubber and gitHub-like'], 'https://github.com'],
    [['open github.com.evil.example'], 'https://github.com'],
    [['gmail'], 'https://mail.evil.example'],
    [[], 'https://github.com'],
    [['github'], 'not a url'],
  ])('does not count %j as naming %s', (texts, origin) => {
    expect(userNamesSite(texts, origin)).toBe(false);
  });
});
