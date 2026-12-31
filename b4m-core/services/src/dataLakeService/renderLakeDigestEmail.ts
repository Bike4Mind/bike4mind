import { LAKE_DIGEST_ONE_CLICK_UNSUBSCRIBE_API_PATH, LAKE_DIGEST_UNSUBSCRIBE_PATH } from '@bike4mind/common';
import { escapeHtml, wrapEmail } from '../notificationEmail';

/** Files listed per lake before the section says "and N more". */
export const LAKE_DIGEST_MAX_FILES_PER_SECTION = 10;

export interface LakeDigestFile {
  fileName: string;
  /** Host of the page research found the file on, when it came from research. */
  host?: string;
}

export interface LakeDigestSection {
  lakeId: string;
  lakeName: string;
  /** Every new file in the section's window, newest first. */
  files: LakeDigestFile[];
  /** The feed read stopped before the start of the window, so `files` undercounts. */
  capped: boolean;
  /** How many of `files` research found, counted over all of them and not only the listed ones. */
  researchFoundCount: number;
  /** Set for a weekly section: the start of its window, named in the heading. */
  since?: Date;
  /** Pending decisions the reader can act on. Set only for a lake the recipient manages. */
  decisionsWaiting?: number;
  unsubscribeToken: string;
}

export interface LakeDigestEmailInput {
  appUrl: string;
  sections: LakeDigestSection[];
  /** Token for the footer link that stops every lake digest. */
  unsubscribeAllToken: string;
}

export interface LakeDigestEmail {
  subject: string;
  html: string;
  headers: {
    'List-Unsubscribe': string;
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click';
  };
}

const MAX_NAMES_CHARS = 200;

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const SINCE_FORMAT = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});

const trimmed = (value: string) => (value.length > MAX_NAMES_CHARS ? `${value.slice(0, MAX_NAMES_CHARS)}...` : value);

/**
 * The one email a user gets per digest run, holding their daily and weekly sections. File names and sources come from the web, so every
 * interpolated value is escaped. Spend, drop reasons and amounts never appear here: an email can
 * be forwarded.
 */
export function renderLakeDigestEmail(input: LakeDigestEmailInput): LakeDigestEmail {
  const base = input.appUrl.replace(/\/+$/, '');
  const unsubscribeUrl = (token: string) => `${base}${LAKE_DIGEST_UNSUBSCRIBE_PATH}#token=${encodeURIComponent(token)}`;

  const sections = input.sections.map(section => {
    const lakeUrl = `${base}/lakes/${encodeURIComponent(section.lakeId)}`;
    const shown = section.files.slice(0, LAKE_DIGEST_MAX_FILES_PER_SECTION);
    const hiddenCount = section.files.length - shown.length;
    const headline = section.capped
      ? `${section.files.length}+ new files`
      : plural(section.files.length, 'new file', 'new files');

    const sinceText = section.since ? `, since ${SINCE_FORMAT.format(section.since).replace(',', '')}` : '';

    const researchText =
      !section.capped && section.files.length === 1 && section.researchFoundCount === 1
        ? 'Research found this file.'
        : `Research found ${section.capped ? 'at least ' : ''}${section.researchFoundCount} of these files.`;
    const researchLine = section.researchFoundCount > 0 ? `<p>${researchText}</p>` : '';

    const items = shown
      .map(file => {
        const source = file.host ? ` <span style="color:#666">(${escapeHtml(trimmed(file.host))})</span>` : '';
        return `<li>${escapeHtml(trimmed(file.fileName))}${source}</li>`;
      })
      .join('');
    const more =
      hiddenCount > 0 || section.capped
        ? `<p><a href="${escapeHtml(`${lakeUrl}?tab=new`)}">${
            hiddenCount > 0 ? `and ${hiddenCount} more` : 'See what is new'
          }</a></p>`
        : '';
    const decisions =
      section.decisionsWaiting && section.decisionsWaiting > 0
        ? `<p><a href="${escapeHtml(`${lakeUrl}?tab=decisions`)}">${plural(
            section.decisionsWaiting,
            'item is',
            'items are'
          )} waiting for a decision</a></p>`
        : '';

    return (
      `<h3><a href="${escapeHtml(lakeUrl)}">${escapeHtml(trimmed(section.lakeName))}</a>: ${escapeHtml(headline + sinceText)}</h3>` +
      `${researchLine}<ul>${items}</ul>${more}${decisions}` +
      `<p style="font-size:12px"><a href="${escapeHtml(unsubscribeUrl(section.unsubscribeToken))}">Stop emails for this lake</a></p>`
    );
  });

  const footer =
    'You are receiving this because you subscribed to the digest for these data lakes. ' +
    `<a href="${escapeHtml(unsubscribeUrl(input.unsubscribeAllToken))}">Stop all lake digests</a>`;

  return {
    subject: plural(input.sections.length, 'data lake has', 'data lakes have') + ' new files',
    html: wrapEmail(`<p>Here is what was added to your data lakes.</p>${sections.join('')}`, footer),
    // The mail client's Unsubscribe button stops every lake digest, like the footer link.
    headers: {
      'List-Unsubscribe': `<${base}${LAKE_DIGEST_ONE_CLICK_UNSUBSCRIBE_API_PATH}?token=${encodeURIComponent(input.unsubscribeAllToken)}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}
