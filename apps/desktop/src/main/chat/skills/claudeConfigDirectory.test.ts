import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeConfigDirectory } from './claudeConfigDirectory';

const HOME = resolve('/home/dev');

describe('claudeConfigDirectory', () => {
  it('is ~/.claude when CLAUDE_CONFIG_DIR is unset', () => {
    expect(claudeConfigDirectory({}, HOME)).toBe(join(HOME, '.claude'));
  });

  it('uses an absolute CLAUDE_CONFIG_DIR, resolved', () => {
    const configured = resolve('/srv/claude-config');
    expect(claudeConfigDirectory({ CLAUDE_CONFIG_DIR: configured }, HOME)).toBe(configured);
    expect(claudeConfigDirectory({ CLAUDE_CONFIG_DIR: `${configured}/sub/..` }, HOME)).toBe(configured);
  });

  it('ignores a relative CLAUDE_CONFIG_DIR', () => {
    expect(claudeConfigDirectory({ CLAUDE_CONFIG_DIR: 'config/claude' }, HOME)).toBe(join(HOME, '.claude'));
  });

  it.each(['', '   ', '\t\n'])('ignores a blank CLAUDE_CONFIG_DIR (%j)', blank => {
    expect(claudeConfigDirectory({ CLAUDE_CONFIG_DIR: blank }, HOME)).toBe(join(HOME, '.claude'));
  });

  it('trims whitespace around an absolute value', () => {
    const configured = resolve('/srv/claude-config');
    expect(claudeConfigDirectory({ CLAUDE_CONFIG_DIR: `  ${configured}  ` }, HOME)).toBe(configured);
  });
});
