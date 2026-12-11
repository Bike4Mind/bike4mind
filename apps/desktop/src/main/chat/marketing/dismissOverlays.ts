import { z } from 'zod';
import type { BrowserPage } from '../tools/types';
import { consentDecline } from './emailCodeLogin';

/** A dialog can open another behind it, so a capture gets a few rounds, not an open-ended loop. */
const MAX_ROUNDS = 3;
/** How long the page gets to animate a closed overlay away, in ms. */
const CLOSE_SETTLE_MS = 800;
const SNAPSHOT_CHARS = 8000;

const SAFE_CLOSE_SOURCE =
  '^(close|dismiss|x|\\u00d7|\\u2715|not now|skip|skip for now|got it|no thanks|maybe later)' +
  '(\\s+(dialog|modal|popup|banner|message|welcome))?[.!]?$';

/**
 * Runs in the page. Finds each visible dialog or popover and, with `act`, clicks its safe close
 * control, matched by the whole label so "Close account" or "Accept" never qualifies. Reports how
 * many are open, how many had a safe control, and the ones that had none.
 */
const overlayScript = (act: boolean): string => String.raw`(function (act) {
  var safe = new RegExp(${JSON.stringify(SAFE_CLOSE_SOURCE)}, 'i');
  var selector = 'dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [popover]';
  function visible(el) {
    var style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && el.getAttribute('aria-hidden') !== 'true' &&
      el.getClientRects().length > 0;
  }
  function open(el) {
    if (!el.hasAttribute('popover')) return true;
    try { return el.matches(':popover-open'); } catch (error) { return false; }
  }
  function labelOf(el) {
    return (el.getAttribute('aria-label') || el.innerText || el.textContent || el.getAttribute('title') || '')
      .replace(/\s+/g, ' ').trim();
  }
  var overlays = Array.prototype.filter.call(document.querySelectorAll(selector), function (el) {
    return visible(el) && open(el);
  });
  var clicked = 0;
  var unclosable = [];
  overlays.forEach(function (overlay) {
    var control = Array.prototype.find.call(
      overlay.querySelectorAll('button, [role="button"], a[href], input[type="button"]'),
      function (candidate) {
        if (candidate.disabled || !visible(candidate)) return false;
        // A button defaults to type submit, which only submits when it sits in a form.
        if (candidate.type === 'submit' && candidate.form) return false;
        return safe.test(labelOf(candidate) || (candidate.value || ''));
      }
    );
    if (control) { if (act) control.click(); clicked++; return; }
    unclosable.push(labelOf(overlay).slice(0, 60) || overlay.getAttribute('role') || 'dialog');
  });
  return { open: overlays.length, clicked: clicked, unclosable: unclosable };
})(${act})`;

const overlayReportSchema = z.object({
  open: z.number().int().nonnegative(),
  clicked: z.number().int().nonnegative(),
  unclosable: z.array(z.string()),
});

export interface DismissOverlaysResult {
  /** What still covers the page after the attempts, by the overlay's first words; empty when it is clear. */
  remaining: string[];
}

/**
 * Clears what a screenshot should not show: declines a consent banner, then closes visible dialogs
 * and popovers through a close control, pressing Escape once when one has none. It never presses
 * anything that accepts, confirms, deletes or submits. An overlay it cannot close is reported, not an error.
 */
export async function dismissOverlays(page: BrowserPage): Promise<DismissOverlaysResult> {
  const banner = consentDecline(await page.snapshot(SNAPSHOT_CHARS));
  // A banner that vanished between snapshot and click is harmless.
  if (banner) await page.click(banner.ref).catch(() => undefined);

  let escaped = false;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const report = overlayReportSchema.parse(await page.evaluate(overlayScript(true)));
    if (report.open === 0) return { remaining: [] };
    if (report.clicked === 0) {
      if (escaped) break;
      escaped = true;
      await page.press('Escape');
    }
    await page.settle(CLOSE_SETTLE_MS);
  }
  const final = overlayReportSchema.parse(await page.evaluate(overlayScript(false)));
  if (final.open === 0) return { remaining: [] };
  return { remaining: final.unclosable.length > 0 ? final.unclosable : ['a dialog'] };
}
