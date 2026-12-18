import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type { Options } from 'react-markdown';

/**
 * remark-gfm configured with single-tilde strikethrough DISABLED.
 *
 * remark-gfm's `singleTilde` option defaults to true, so a lone `~` that the LLM
 * uses as an "approximately" shorthand (e.g. `~$15M ... ~$40M`) renders the text
 * between two tildes as strikethrough. Disabling it keeps real strikethrough
 * (`~~text~~`) working while leaving single tildes as literal text.
 *
 * Use this in every renderer that displays LLM / AI-generated markdown so the
 * behavior stays consistent and the fix does not drift across surfaces.
 */
export const remarkGfmNoSingleTilde: [typeof remarkGfm, { singleTilde: false }] = [remarkGfm, { singleTilde: false }];

/**
 * remark plugins for assistant replies. remark-breaks renders a single newline as a line break, so
 * line-per-item text the model writes without blank lines (an email signature, an address) keeps
 * its lines; it only rewrites soft breaks in prose, so code, tables and list structure are unchanged.
 */
export const assistantReplyRemarkPlugins: NonNullable<Options['remarkPlugins']> = [
  remarkGfmNoSingleTilde,
  remarkBreaks,
  [remarkMath, { singleDollarTextMath: false }],
];

export { promoteInlineLatexDollars, replaceInlineSpans, unescapedDelimiter } from '@bike4mind/common';
