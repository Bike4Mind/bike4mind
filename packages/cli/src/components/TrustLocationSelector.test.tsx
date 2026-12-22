import { describe, it, expect, vi } from 'vitest';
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
    // Not `.bike4mind/config.json`: the user-settings label contains it as a substring.
    expect(frame).not.toContain('team-wide');
    expect(frame.match(/settings/g)).toHaveLength(2);
  });

  it('offers only user settings outside a project', () => {
    const frame = frameFor(false);
    expect(frame).toContain('~/.bike4mind/config.json');
    expect(frame.match(/settings/g)).toHaveLength(1);
  });

  it('cancels on Esc without choosing a place', async () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const { lastFrame, stdin } = render(<TrustLocationSelector inProject onSelect={onSelect} onCancel={onCancel} />);
    expect(lastFrame()).toContain('Esc to cancel');

    stdin.write('\x1b');

    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledOnce());
    expect(onSelect).not.toHaveBeenCalled();
  });
});
