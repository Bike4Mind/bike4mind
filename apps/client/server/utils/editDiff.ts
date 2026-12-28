import { diffLines } from 'diff';

const CONTEXT_EDGE_LINES = 3;

/** diffLines keeps each line's terminator in `value`; only the last line of a file may lack one. */
const linesOf = (value: string): string[] => (value.endsWith('\n') ? value.slice(0, -1) : value).split('\n');

/** The AI edit preview: counts, and one display line per `\n` in `hunks` (DiffPreview.tsx colors each by its prefix). */
export function buildEditDiff(original: string, edited: string) {
  let additions = 0;
  let deletions = 0;
  let changes = 0;
  const output: string[] = [];

  // The edit route trims the AI answer, so an unchanged last line may have lost its line break.
  for (const part of diffLines(original, edited, { ignoreNewlineAtEof: true })) {
    if (part.added) {
      additions += part.count || 0;
      changes++;
      output.push(...linesOf(part.value).map(line => `+ ${line}`));
    } else if (part.removed) {
      deletions += part.count || 0;
      changes++;
      output.push(...linesOf(part.value).map(line => `- ${line}`));
    } else {
      const context = part.value
        .split('\n')
        .filter(Boolean)
        .map(line => `  ${line}`);
      if (context.length > CONTEXT_EDGE_LINES * 2) {
        output.push(...context.slice(0, CONTEXT_EDGE_LINES), '  ...', ...context.slice(-CONTEXT_EDGE_LINES));
      } else {
        output.push(...context);
      }
    }
  }

  return { additions, deletions, changes, hunks: output.join('\n') };
}
