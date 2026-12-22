import { z } from 'zod';
import { attempt, sleep } from './bobAbort';
import { mayClick } from './bobRefusals';

export const consentControlSchema = z.object({
  ref: z.string(),
  label: z.string(),
  submits: z.boolean(),
  link: z.boolean(),
});
export type ConsentControl = z.infer<typeof consentControlSchema>;

const consentControlsSchema = z.array(consentControlSchema);

/**
 * () => ConsentControl[]. The clickable controls of every visible cookie or consent banner: an
 * overlay (a dialog, or something fixed or sticky on screen) whose text talks about cookies or
 * consent. Each control gets a `data-b4m-ref` so the browser's own click (CLICK_REF in
 * chat/browser/pageScripts.ts) can press it; refs continue after any the snapshot already stamped.
 */
export const CONSENT_CONTROLS = String.raw`(() => {
  var isJsdom = navigator.userAgent.indexOf('jsdom') !== -1;
  var ATTR = 'data-b4m-ref';
  var TOPIC = /cookie|consent|gdpr|tracking|your privacy/i;
  var HINT = '[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[id*=gdpr i],[class*=gdpr i],' +
    '[aria-label*=cookie i],[aria-label*=consent i],[role=dialog],[role=alertdialog],[aria-modal=true],dialog';
  var CONTROLS = 'button,[role=button],a,input[type=button],input[type=submit]';
  function clean(value) { return (value || '').replace(/\s+/g, ' ').trim(); }
  function visible(el) {
    if (el.closest('[hidden],[aria-hidden=true]')) return false;
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return isJsdom || el.getClientRects().length > 0;
  }
  function overlay(el) {
    if (el.matches('[role=dialog],[role=alertdialog],[aria-modal=true],dialog')) return true;
    for (var at = el; at && at !== document.body; at = at.parentElement) {
      var position = window.getComputedStyle(at).position;
      if (position === 'fixed' || position === 'sticky') return true;
    }
    return false;
  }
  var next = 1;
  document.querySelectorAll('[' + ATTR + ']').forEach(function (el) {
    var value = Number(el.getAttribute(ATTR));
    if (Number.isSafeInteger(value) && value >= next) next = value + 1;
  });
  var seen = new Set();
  var out = [];
  document.querySelectorAll(HINT).forEach(function (box) {
    if (!visible(box) || !overlay(box) || !TOPIC.test(box.textContent || '')) return;
    box.querySelectorAll(CONTROLS).forEach(function (el) {
      if (seen.has(el) || out.length >= 40 || !visible(el) || el.disabled) return;
      seen.add(el);
      var href = el.tagName === 'A' ? (el.getAttribute('href') || '') : '';
      var label = clean(el.getAttribute('aria-label')) || clean(el.innerText !== undefined && !isJsdom ? el.innerText : el.textContent) ||
        clean(el.value) || clean(el.getAttribute('title'));
      var ref = el.getAttribute(ATTR);
      if (!ref) { ref = String(next++); el.setAttribute(ATTR, ref); }
      out.push({
        ref: ref,
        label: label.slice(0, 120),
        submits: !!el.form && el.type === 'submit',
        link: href !== '' && href.charAt(0) !== '#' && !/^javascript:/i.test(href)
      });
    });
  });
  return out;
})()`;

const DECLINE =
  /\b(decline|reject|refuse|deny|disagree|opt[\s-]?out)\b|\bonly\s+(the\s+)?(strictly\s+)?(necessary|essential|required)\b|\b(necessary|essential|required)\s+(cookies\s+)?only\b|\b(use|allow|accept)\s+(only\s+)?(necessary|essential|required)\b|\bdo\s+not\s+(accept|consent|agree|allow)\b|\bdon'?t\s+(accept|allow|agree)\b|\bno,?\s+thanks?\b|\bcontinue\s+without\b/i;
const DISMISS = /^(close|dismiss|x|\u00d7|\u2715|close (banner|dialog|notice))$/i;
const ACCEPT = /\b(accept|agree|allow|consent|ok|okay|got\s+it|understood)\b/i;

/**
 * The control that clears a consent banner while consenting to as little as possible: a decline
 * choice, else a plain close, else accept only when the banner offers no way to decline.
 */
export function chooseConsentControl(controls: readonly ConsentControl[]): ConsentControl | undefined {
  const allowed = controls.filter(mayClick);
  return (
    allowed.find(c => DECLINE.test(c.label)) ??
    allowed.find(c => DISMISS.test(c.label.trim())) ??
    (controls.some(c => DECLINE.test(c.label)) ? undefined : allowed.find(c => ACCEPT.test(c.label)))
  );
}

export interface ConsentPage {
  evaluate(expression: string): Promise<unknown>;
  click(ref: string): Promise<string>;
}

/**
 * Clears consent banners, a round at a time since some only offer "Reject all" after "Manage".
 * Returns the labels it clicked, in order.
 */
export async function dismissConsent(
  page: ConsentPage,
  bounds: { rounds: number; pauseMs: number },
  signal: AbortSignal
): Promise<string[]> {
  const clicked: string[] = [];
  for (let round = 0; round < bounds.rounds; round++) {
    const raw = await attempt(() => page.evaluate(CONSENT_CONTROLS), signal);
    const parsed = consentControlsSchema.safeParse(raw);
    if (!parsed.success) break;
    const choice = chooseConsentControl(parsed.data);
    if (!choice) break;
    if ((await attempt(() => page.click(choice.ref), signal)) === undefined) break;
    clicked.push(choice.label);
    await sleep(bounds.pauseMs, signal);
  }
  return clicked;
}
