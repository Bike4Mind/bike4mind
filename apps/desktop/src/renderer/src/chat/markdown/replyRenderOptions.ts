import { createContext } from 'react';

/**
 * Per-render options a reply's markdown components read without threading props through
 * ReplyMarkdown's COMPONENTS, which stays one module-level value. Set by ReplyMarkdown.
 */
export interface ReplyRenderOptions {
  /** The round is still being written, so a fence may be half a diagram. */
  streaming: boolean;
}

export const ReplyRenderOptionsContext = createContext<ReplyRenderOptions>({ streaming: false });
