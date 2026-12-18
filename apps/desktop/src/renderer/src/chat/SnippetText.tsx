import Box from '@mui/joy/Box';
import { useTheme } from '@mui/joy/styles';

const MARK = /<mark>([\s\S]*?)<\/mark>/g;

export type SnippetPart = { text: string; marked: boolean };

/**
 * Splits a search snippet on the index's `<mark>` pairs. Everything else, including any other
 * tag-like text in a message, stays plain text: the snippet is never parsed as HTML.
 */
export function snippetParts(snippet: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let last = 0;
  for (const match of snippet.matchAll(MARK)) {
    if (match.index > last) parts.push({ text: snippet.slice(last, match.index), marked: false });
    if (match[1]) parts.push({ text: match[1], marked: true });
    last = match.index + match[0].length;
  }
  if (last < snippet.length) parts.push({ text: snippet.slice(last), marked: false });
  return parts;
}

export function SnippetText({ snippet }: { snippet: string }) {
  const dark = useTheme().palette.mode === 'dark';
  return (
    <>
      {snippetParts(snippet).map((part, index) =>
        part.marked ? (
          <Box
            key={index}
            component="mark"
            sx={{
              color: 'inherit',
              borderRadius: '2px',
              bgcolor: dark ? 'rgba(var(--joy-palette-primary-mainChannel) / 0.35)' : 'primary.softBg',
            }}
          >
            {part.text}
          </Box>
        ) : (
          part.text
        )
      )}
    </>
  );
}
