// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_PANE_MIN_WIDTH,
  ARTIFACT_PANE_WIDTH,
  clampArtifactPaneWidth,
  isArtifactPaneNarrow,
  readArtifactPaneWidth,
  writeArtifactPaneWidth,
} from './artifactPaneWidth';

describe('artifactPaneWidth', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it('clamps to the minimum, and lets the maximum win over it', () => {
    expect(clampArtifactPaneWidth(100)).toBe(ARTIFACT_PANE_MIN_WIDTH);
    expect(clampArtifactPaneWidth(700, 500)).toBe(500);
    expect(clampArtifactPaneWidth(700, 200)).toBe(200);
    expect(clampArtifactPaneWidth(Number.NaN)).toBe(ARTIFACT_PANE_WIDTH);
  });

  it('is narrow only below the minimum', () => {
    expect(isArtifactPaneNarrow(359)).toBe(true);
    expect(isArtifactPaneNarrow(360)).toBe(false);
  });

  it('remembers a width, clamped', () => {
    writeArtifactPaneWidth(800.4);
    expect(readArtifactPaneWidth()).toBe(800);
    writeArtifactPaneWidth(10);
    expect(readArtifactPaneWidth()).toBe(ARTIFACT_PANE_MIN_WIDTH);
  });

  it('falls back to the default when storage is blocked', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => writeArtifactPaneWidth(600)).not.toThrow();
    expect(readArtifactPaneWidth()).toBe(ARTIFACT_PANE_WIDTH);
  });
});
