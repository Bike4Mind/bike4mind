import { describe, it, expect } from 'vitest';
import { ToolCatalog } from '../tools/gateway/toolCatalog';
import { PermissionManager } from './PermissionManager';
import { untrustToolMessage } from './untrustToolMessage';

const TOOL = 'web_search';
const NEITHER = { global: false, projectLocal: false };

function session({ wasTrusted = true, allowedForSession = false } = {}) {
  const permissionManager = new PermissionManager(new ToolCatalog());
  if (allowedForSession) permissionManager.trustToolForSession(TOOL);
  return { wasTrusted, permissionManager };
}

describe('untrustToolMessage', () => {
  it('names the global list alone', () => {
    const message = untrustToolMessage(TOOL, { global: true, projectLocal: false }, session());
    expect(message).toContain(
      'removed from the global (~/.bike4mind/config.json) trusted list. It will ask for permission again.'
    );
    expect(message).not.toContain('project-local');
  });

  it('names the project-local list alone', () => {
    const message = untrustToolMessage(TOOL, { global: false, projectLocal: true }, session());
    expect(message).toContain('removed from the project-local (.bike4mind/local.json) trusted list.');
    expect(message).not.toContain('global (');
  });

  it('names both lists', () => {
    const message = untrustToolMessage(TOOL, { global: true, projectLocal: true }, session());
    expect(message).toContain(
      'removed from the global (~/.bike4mind/config.json) and project-local (.bike4mind/local.json) trusted lists.'
    );
  });

  it('says so when the tool was trusted nowhere', () => {
    expect(untrustToolMessage(TOOL, NEITHER, session({ wasTrusted: false }))).toBe(
      "Tool 'web_search' was not trusted in the global or project-local list; nothing to remove."
    );
  });

  it('reports a trust that only the session held', () => {
    const message = untrustToolMessage(TOOL, NEITHER, session());
    expect(message).toContain('is no longer trusted in this session');
    expect(message).toContain('It will ask for permission again.');
    expect(message).not.toContain('nothing to remove');
  });

  it.each([
    ['a removed trust', { global: true, projectLocal: false }, true],
    ['a session-only trust', NEITHER, true],
    ['no trust', NEITHER, false],
  ])('says a session answer still applies after %s', (_label, result, wasTrusted) => {
    const message = untrustToolMessage(TOOL, result, session({ wasTrusted, allowedForSession: true }));
    expect(message).toContain("Your 'Allow for this session' answer still applies until the session ends.");
    expect(message).not.toContain('ask for permission again');
  });

  it('does not promise a prompt for a tool that never asks', () => {
    const { permissionManager } = session();
    expect(permissionManager.needsPermission('math_evaluate')).toBe(false);
    expect(
      untrustToolMessage(
        'math_evaluate',
        { global: true, projectLocal: false },
        { wasTrusted: true, permissionManager }
      )
    ).toMatch(/trusted list\.$/);
  });
});
