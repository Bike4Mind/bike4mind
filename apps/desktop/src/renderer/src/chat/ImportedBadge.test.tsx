// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ChatImportOrigin } from '@shared/claudeImport';
import { describe, expect, it } from 'vitest';
import { ImportedBadge, importedBadgeLabel } from './ImportedBadge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const origin = (kind: ChatImportOrigin['kind'], forkedAt?: string): ChatImportOrigin => ({
  kind,
  sourceId: 's',
  importedAt: '',
  sourceUpdatedAt: '',
  ...(forkedAt ? { forkedAt } : {}),
});

describe('importedBadgeLabel', () => {
  it('reads as synced for a web chat, which sending here keeps in sync', () => {
    expect(importedBadgeLabel(origin('b4m-web'))).toBe('Synced with web');
    expect(importedBadgeLabel(origin('b4m-web', '2026-01-01'))).not.toContain('Continued here');
  });

  it('keeps the Claude Code and Claude copy', () => {
    expect(importedBadgeLabel(origin('claude-code'))).toBe(
      'Imported from Claude Code. Kept in sync until you continue it here.'
    );
    expect(importedBadgeLabel(origin('claude-code', '2026-01-01'))).toBe(
      'Imported from Claude Code. Continued here, so it no longer syncs.'
    );
    expect(importedBadgeLabel(origin('claude-chat'))).toBe('Imported from Claude.');
  });
});

describe('ImportedBadge', () => {
  async function chipText(value: ChatImportOrigin): Promise<string | null | undefined> {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<ImportedBadge origin={value} />));
    const text = host.querySelector('[data-testid="session-imported-badge"]')?.textContent;
    await act(async () => root.unmount());
    host.remove();
    return text;
  }

  it('marks a synced web chat Web and a local copy of one Copy', async () => {
    expect(await chipText(origin('b4m-web'))).toBe('Web');
    expect(await chipText(origin('b4m-web', '2026-01-01'))).toBe('Copy');
  });

  it("keeps the other sources' chip text once continued", async () => {
    expect(await chipText(origin('claude-code', '2026-01-01'))).toBe('CC');
  });
});
