import { memo } from 'react';
import Box from '@mui/joy/Box';
import Typography from '@mui/joy/Typography';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { BLOCK_COPY_BUTTON_CLASS, CopyMessageButton } from '../CopyMessageButton';
import { fastRenderer } from './highlightElements';
import { codeBlockSx } from './markdownSx';
import { SYNTAX_THEMES } from './syntaxTheme';

/** What a fence with no language hint is highlighted as; it earns no label. */
export const UNKNOWN_LANGUAGE = 'text';

/**
 * The toolbar as a whole is what hides, background included: hidden, it would still paint over
 * the end of the first line and catch clicks there. It stays up while the copy button is
 * reporting an outcome, as revealCopyButtonSx keeps a message's button up.
 */
const TOOLBAR_CLASS = 'b4m-codeblock-toolbar';
export const revealToolbarSx = {
  [`& .${TOOLBAR_CLASS}`]: { opacity: 0, pointerEvents: 'none', transition: 'opacity 120ms' },
  [`&:hover .${TOOLBAR_CLASS}, &:focus-within .${TOOLBAR_CLASS}, & .${TOOLBAR_CLASS}:has([data-state]:not([data-state="idle"]))`]:
    { opacity: 1, pointerEvents: 'auto' },
} as const;

/** The language label and copy button pinned to a block's top-right corner; its parent must spread revealToolbarSx. */
export function CodeBlockToolbar({ code, language }: { code: string; language: string }) {
  return (
    <Box
      sx={{
        position: 'absolute',
        top: 4,
        right: 4,
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        borderRadius: 'sm',
        // Over the code it covers, so the label never reads as part of the code.
        bgcolor: 'background.level1',
      }}
      className={TOOLBAR_CLASS}
      data-testid="reply-codeblock-toolbar"
    >
      {language !== UNKNOWN_LANGUAGE && (
        <Typography level="body-xs" textColor="text.tertiary" sx={{ pl: 0.75 }} data-testid="reply-codeblock-language">
          {language}
        </Typography>
      )}
      <CopyMessageButton
        text={code}
        label="Copy code"
        className={BLOCK_COPY_BUTTON_CLASS}
        testId="reply-codeblock-copy-btn"
      />
    </Box>
  );
}

/**
 * One fenced block, highlighted.
 *
 * Memoized on the code itself rather than on the message: a long reply re-renders on every
 * delta, and tokenizing every block it has already finished on every one of those is the
 * single most expensive thing this component could do. Props are all primitives, so a block
 * whose text has stopped changing re-renders exactly never, however long the reply runs.
 *
 * `bare` drops the frame and the toolbar, for a block shown inside a container that already
 * draws both (MermaidFence's Source panel).
 */
export const CodeBlock = memo(function CodeBlock({
  code,
  language,
  mode,
  bare = false,
}: {
  code: string;
  language: string;
  mode: 'light' | 'dark';
  bare?: boolean;
}) {
  const highlighted = (
    <Box
      sx={bare ? { ...codeBlockSx, border: 'none', borderRadius: 0 } : codeBlockSx}
      data-testid="chat-markdown-code-block"
      data-language={language}
    >
      {/* wrapLines stays off as it was: passing a renderer would otherwise switch it on. */}
      <SyntaxHighlighter
        language={language}
        style={SYNTAX_THEMES[mode]}
        PreTag="div"
        renderer={fastRenderer}
        wrapLines={false}
      >
        {code}
      </SyntaxHighlighter>
    </Box>
  );
  if (bare) return highlighted;

  return (
    // The toolbar sits outside the scroller so it stays put while a long line scrolls under it.
    <Box sx={{ position: 'relative', my: 1.5, ...revealToolbarSx }}>
      {highlighted}
      <CodeBlockToolbar code={code} language={language} />
    </Box>
  );
});
