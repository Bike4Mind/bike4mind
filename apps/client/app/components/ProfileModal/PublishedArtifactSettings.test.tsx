import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CssVarsProvider, extendTheme } from '@mui/joy/styles';
import { getThemeConfig } from '@client/app/utils/themes';
import type { ManagedArtifact } from '@client/app/utils/publishApi';
import { PublishedArtifactSettings, type PublishedArtifactSettingsProps } from './PublishedArtifactSettings';

vi.mock('@client/app/components/common/ManageSharingPanel', () => ({ ManageSharingPanel: () => null }));

const appTheme = extendTheme({ ...getThemeConfig() });

const artifact = (overrides: Partial<ManagedArtifact> = {}): ManagedArtifact => ({
  publicId: 'pg1',
  tier: 'user',
  scopeId: 'u1',
  slug: 's',
  title: 'Page',
  visibility: 'public',
  source: { kind: 'bundle' },
  ...overrides,
});

const renderSettings = (a: ManagedArtifact, props: Partial<PublishedArtifactSettingsProps> = {}) => {
  const noop = vi.fn();
  render(
    <CssVarsProvider theme={appTheme}>
      <PublishedArtifactSettings
        artifact={a}
        url="https://example.test/p/s"
        tagVocabulary={[]}
        busy={false}
        exporting={null}
        refreshing={false}
        sharingOpen={false}
        onToggleSharing={noop}
        onGateChange={noop}
        onTagsChange={noop}
        onVisibilityChange={noop}
        onCommentsChange={noop}
        onAgentUpdatesChange={noop}
        onExport={noop}
        onPrint={noop}
        onRefresh={noop}
        onRestore={noop}
        onDelete={noop}
        {...props}
      />
    </CssVarsProvider>
  );
};

const agentSwitch = () =>
  screen.getByTestId('published-artifact-agent-updates-pg1').querySelector('input') as HTMLInputElement;

describe('PublishedArtifactSettings restore button', () => {
  it.each([
    ['Restore the previous version', { sha256Index: 'abc' }],
    ['No previous version to restore', undefined],
  ])('is named "%s"', (name, previousVersionMeta) => {
    renderSettings(artifact({ previousVersionMeta }));
    expect(screen.getByRole('button', { name })).toBe(screen.getByTestId('published-artifact-restore-pg1'));
  });
});

describe('PublishedArtifactSettings agent updates switch', () => {
  it('is on only while the grant matches the visibility', () => {
    renderSettings(artifact({ agentUpdatePermission: { visibility: 'public' } }));
    expect(agentSwitch().checked).toBe(true);
  });

  it('is off for a grant made at another visibility', () => {
    renderSettings(artifact({ agentUpdatePermission: { visibility: 'private' } }));
    expect(agentSwitch().checked).toBe(false);
  });

  it.each([
    [null, true],
    [{ visibility: 'public' }, false],
  ] as const)('with grant %j, a click asks for %s', (grant, expected) => {
    const onAgentUpdatesChange = vi.fn();
    renderSettings(artifact({ agentUpdatePermission: grant }), { onAgentUpdatesChange });
    fireEvent.click(agentSwitch());
    expect(onAgentUpdatesChange).toHaveBeenCalledWith(expected);
  });

  it('is disabled while another write is in flight', () => {
    renderSettings(artifact(), { busy: true });
    expect(agentSwitch().disabled).toBe(true);
  });
});
