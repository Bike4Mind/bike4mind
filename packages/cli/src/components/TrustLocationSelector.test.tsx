import { describe, it, expect } from 'vitest';
import React from 'react';
import { render } from 'ink-testing-library';
import { TrustLocationSelector } from './TrustLocationSelector';

describe('TrustLocationSelector', () => {
  function frameFor(inProject: boolean): string {
    const { lastFrame } = render(
      <TrustLocationSelector inProject={inProject} onSelect={() => {}} onCancel={() => {}} />
    );
    return lastFrame() ?? '';
  }

  it('offers only project-local and user settings in a project', () => {
    const frame = frameFor(true);
    expect(frame).toContain('.bike4mind/local.json');
    expect(frame).toContain('~/.bike4mind/config.json');
    expect(frame).not.toContain('team-wide');
    expect(frame).not.toContain('Checked in at');
  });

  it('offers only user settings outside a project', () => {
    const frame = frameFor(false);
    expect(frame).toContain('~/.bike4mind/config.json');
    expect(frame).not.toContain('Project settings');
  });
});
