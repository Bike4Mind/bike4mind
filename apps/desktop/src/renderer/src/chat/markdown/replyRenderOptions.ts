import { createContext } from 'react';

/**
 * Per-render options a reply's markdown components read without threading props through
 * buildComponents, which is memoized on the theme mode alone. Set by ReplyMarkdown.
 */
export interface ReplyRenderOptions {
  /** The round is still being written, so a fence may be half a diagram. */
  streaming: boolean;
}

export const ReplyRenderOptionsContext = createContext<ReplyRenderOptions>({ streaming: false });
