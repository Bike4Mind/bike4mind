import { describe, it, expect } from 'vitest';
import { untrustToolMessage } from './untrustToolMessage';

describe('untrustToolMessage', () => {
  it('names the global list alone', () => {
    const message = untrustToolMessage('web_search', { global: true, projectLocal: false });
    expect(message).toContain('removed from the global (~/.bike4mind/config.json) trusted list.');
    expect(message).not.toContain('project-local');
  });

  it('names the project-local list alone', () => {
    const message = untrustToolMessage('web_search', { global: false, projectLocal: true });
    expect(message).toContain('removed from the project-local (.bike4mind/local.json) trusted list.');
    expect(message).not.toContain('global (');
  });

  it('names both lists', () => {
    const message = untrustToolMessage('web_search', { global: true, projectLocal: true });
    expect(message).toContain(
      'removed from the global (~/.bike4mind/config.json) and project-local (.bike4mind/local.json) trusted lists.'
    );
  });

  it('says so when the tool was trusted in neither list', () => {
    expect(untrustToolMessage('web_search', { global: false, projectLocal: false })).toBe(
      "Tool 'web_search' was not trusted in the global or project-local list; nothing to remove."
    );
  });
});
