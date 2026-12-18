import { compareCores, parseVersion } from './semver';
import type { WhatsNewCategory, WhatsNewFile, WhatsNewVersion } from './whatsNew';

/** What main knows about this launch; see main/update/whatsNew.ts. */
export interface WhatsNewLaunchInfo {
  currentVersion: string;
  /** The version the previous launch ran; null on the first launch ever recorded. */
  previousVersion: string | null;
  /** The highest version whose after-update card was dismissed or opened. */
  seenVersion: string | null;
}

export type WhatsNewCounts = Record<WhatsNewCategory, number>;

/** How many versions the What's new section lists before "Show older versions". */
export const WHATS_NEW_VISIBLE_LIMIT = 5;

/** Must match NO_USER_FACING_CHANGES in scripts/desktop_whats_new.py, which writes the GitHub release text. */
export const NO_USER_FACING_CHANGES = 'Behind-the-scenes updates; nothing new to try in this version.';

/**
 * Compares the numeric core only, so `0.2.0-dev.abc` and `0.2.0` are the same release (local and
 * dev builds carry such suffixes; see isNewerRelease in update.ts). Unparseable is never newer.
 */
function compareCore(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  return compareCores(a, b);
}

export function isCoreNewer(candidate: string, baseline: string): boolean {
  return (compareCore(candidate, baseline) ?? 0) > 0;
}

export function isSameCore(left: string, right: string): boolean {
  return compareCore(left, right) === 0;
}

/** The bundled versions strictly newer than `previousVersion` and at most `currentVersion`, newest first. */
export function versionsSince(
  file: WhatsNewFile,
  previousVersion: string | null,
  currentVersion: string
): WhatsNewVersion[] {
  if (previousVersion === null) return [];
  return file.versions.filter(entry => {
    const notAhead = compareCore(entry.version, currentVersion);
    return isCoreNewer(entry.version, previousVersion) && notAhead !== null && notAhead <= 0;
  });
}

export function summarizeCounts(versions: readonly WhatsNewVersion[]): WhatsNewCounts {
  const counts: WhatsNewCounts = { new: 0, improved: 0, fixed: 0 };
  for (const version of versions) {
    for (const entry of version.entries) counts[entry.category] += 1;
  }
  return counts;
}

export interface WhatsNewCardText {
  title: string;
  summary: string;
}

export function whatsNewCardText(
  currentVersion: string,
  previousVersion: string,
  counts: WhatsNewCounts
): WhatsNewCardText {
  const parts = [
    counts.new > 0 ? `${counts.new} new` : null,
    counts.improved > 0 ? `${counts.improved} improved` : null,
    counts.fixed > 0 ? `${counts.fixed} fixed` : null,
  ].filter((part): part is string => part !== null);
  return {
    title: `Updated to ${currentVersion}`,
    summary: parts.length > 0 ? `${parts.join(', ')} since ${previousVersion}.` : NO_USER_FACING_CHANGES,
  };
}

/**
 * The card's text when this launch earned an after-update card, else null: an upgrade from a
 * recorded version, not yet seen, with at least one bundled entry since that version.
 */
export function whatsNewCardFor(launch: WhatsNewLaunchInfo, file: WhatsNewFile): WhatsNewCardText | null {
  const { currentVersion, previousVersion, seenVersion } = launch;
  if (previousVersion === null || !isCoreNewer(currentVersion, previousVersion)) return null;
  if (seenVersion !== null && !isCoreNewer(currentVersion, seenVersion)) return null;
  const counts = summarizeCounts(versionsSince(file, previousVersion, currentVersion));
  if (counts.new + counts.improved + counts.fixed === 0) return null;
  return whatsNewCardText(currentVersion, previousVersion, counts);
}

/**
 * The versions the section opens with: the installed one plus any since the last run, capped at
 * WHATS_NEW_VISIBLE_LIMIT. A build the bundle does not name (a dev run ahead of it) shows the newest.
 */
export function initialVersions(
  file: WhatsNewFile,
  currentVersion: string,
  previousVersion: string | null
): WhatsNewVersion[] {
  const since = new Set(versionsSince(file, previousVersion, currentVersion));
  const chosen = file.versions.filter(entry => since.has(entry) || isSameCore(entry.version, currentVersion));
  const shown = chosen.length > 0 ? chosen : file.versions.slice(0, 1);
  return shown.slice(0, WHATS_NEW_VISIBLE_LIMIT);
}
