import { getLinkedFolder } from './linkedFolder';
import { scanProjectFolderCached, type ProjectScan } from './projectScan';

/**
 * The compact project kit Direct carries on every turn of a production linked to a project folder: what the scan
 * found, in a few hundred tokens, plus the rule that on-screen claims come from the project. Direct gets this text,
 * never file access to the folder. Appended by withDirectorContext (directedSession.ts).
 */

const KIT_MAX_CHARS = 2000;

export const PROJECT_GROUNDING_RULE =
  'Every name, number or feature claim shown on screen or spoken must appear in this project kit or the brief; ' +
  'never invent stats, customers, prices or features. Quote the listed copy verbatim. Prefer the project ' +
  'screenshots (the brand kit product images) for anything that shows the product UI, and keep generated shots ' +
  'for mood, people and the hook.';

const quote = (value: string): string => `"${value.replace(/"/g, "'")}"`;

export function buildProjectKit(scan: ProjectScan, screenshots: readonly string[] = []): string {
  const lines = ['Project kit (read from the linked project folder):'];
  if (scan.name) lines.push(`- Name: ${scan.name}`);
  if (scan.tagline) lines.push(`- Tagline: ${scan.tagline}`);
  if (scan.summary && scan.summary !== scan.tagline) lines.push(`- About: ${scan.summary}`);
  if (scan.copy.length) lines.push(`- Copy to quote verbatim: ${scan.copy.map(quote).join(', ')}`);
  if (scan.colors.length) lines.push(`- Colours: ${scan.colors.join(', ')}`);
  if (scan.fontFamily) lines.push(`- Font: ${scan.fontFamily}`);
  if (screenshots.length) lines.push(`- Screenshots: ${screenshots.join('; ')}`);
  lines.push(PROJECT_GROUNDING_RULE);
  const kit = lines.join('\n');
  return kit.length > KIT_MAX_CHARS ? `${kit.slice(0, KIT_MAX_CHARS - 3)}...` : kit;
}

/** The kit for a production, or undefined when no folder is linked or it cannot be read. */
export async function loadProjectKit(
  productionId: string,
  warn: (message: string) => void
): Promise<string | undefined> {
  const folder = getLinkedFolder(productionId);
  if (!folder) return undefined;
  try {
    return buildProjectKit(await scanProjectFolderCached(folder));
  } catch (error) {
    warn(`DIRECT: could not read the linked project folder; directing without the project kit: ${String(error)}`);
    return undefined;
  }
}
