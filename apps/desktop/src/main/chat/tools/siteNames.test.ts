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
    [['open https://linear.app/team'], 'https://linear.app'],
    [['open notion.so'], 'https://notion.so'],
    [['open https://github.com@evil.example/'], 'https://evil.example'],
    [['please open github.com.'], 'https://github.com'],
    [['Is github.com down?'], 'https://github.com'],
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
    [['open github.com'], 'https://github.com.'],
    [['open g\u0456thub.com'], 'https://github.com'],
    [['open github\u00e9.com'], 'https://github.com'],
    [['look at https://evil.example/?next=github.com'], 'https://github.com'],
    [['look at https://evil.example/github.com/x#github.com'], 'https://github.com'],
    [['look at evil.example/?next=github.com'], 'https://github.com'],
    [['look at evil.example/?q=github'], 'https://github.com'],
    [['look at https://evil.example/?q=github'], 'https://github.com'],
    [['https://github.com@evil.example/'], 'https://github.com'],
    [['github.com@evil.example'], 'https://github.com'],
    [['open linear and notion and slack and outlook'], 'https://linear.app'],
    [['open notion'], 'https://notion.so'],
    [['open slack'], 'https://app.slack.com'],
    [['open outlook'], 'https://outlook.office.com'],
  ])('does not count %j as naming %s', (texts, origin) => {
    expect(userNamesSite(texts, origin)).toBe(false);
  });
});
