import { z } from 'zod';
import { PAGE_HELPERS } from '../chat/browser/pageScripts';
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
 * () => ConsentControl[]. The clickable controls of every visible cookie banner: an overlay (a
 * dialog, or something fixed or sticky on screen) that, or whose ancestor, is named for cookies,
 * consent or GDPR by id, class or aria-label. Its text never counts: terms, privacy and export
 * dialogs mention cookies too, and the set of such sentences is open-ended. Each control gets a
 * `data-b4m-ref` so the browser's own click (CLICK_REF in chat/browser/pageScripts.ts) can press
 * it; refs continue after any the snapshot already stamped.
 */
export const CONSENT_CONTROLS = String.raw`(() => {
  ${PAGE_HELPERS}
  var ATTR = 'data-b4m-ref';
  var NAMED = /cookie|consent|gdpr/i;
  var DIALOG = '[role=dialog],[role=alertdialog],[aria-modal=true],dialog';
  var HINT = '[id*=cookie i],[class*=cookie i],[id*=consent i],[class*=consent i],[id*=gdpr i],[class*=gdpr i],' +
    '[aria-label*=cookie i],[aria-label*=consent i],[role=dialog],[role=alertdialog],[aria-modal=true],dialog';
  var CONTROLS = 'button,[role=button],a,input[type=button],input[type=submit]';
  function overlay(el) {
    if (el.closest(DIALOG)) return true;
    for (var at = el; at && at !== document.body; at = at.parentElement) {
      var position = window.getComputedStyle(at).position;
      if (position === 'fixed' || position === 'sticky') return true;
    }
    return false;
  }
  function aboutCookies(box) {
    for (var at = box; at && at !== document.body; at = at.parentElement) {
      var name = (at.id || '') + ' ' + (at.getAttribute('class') || '') + ' ' + (at.getAttribute('aria-label') || '');
      if (NAMED.test(name)) return true;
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
    if (!visible(box) || !overlay(box) || !aboutCookies(box)) return;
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

const REJECT =
  /\b(decline|reject|refuse|deny|disagree|opt[\s-]?out)\b|\bdo\s+not\s+(accept|consent|agree|allow)\b|\bdon'?t\s+(accept|allow|agree)\b|\bno,?\s+thanks?\b|\bcontinue\s+without\b/i;
// Anchored at the end so "Accept essential and analytics cookies" is not read as a decline.
const NECESSARY_ONLY =
  /\bonly\s+(the\s+)?(strictly\s+)?(necessary|essential|required)\b|\b(necessary|essential|required)\s+(cookies\s+)?only\b|^(use|allow|accept)\s+(only\s+)?(strictly\s+)?(necessary|essential|required)(\s+cookies)?$/i;
const MANAGE = /\b(manage|preferences|settings|customi[sz]e|options|choices)\b/i;
const DISMISS = /^(close|dismiss|x|\u00d7|\u2715|close (banner|dialog|notice))$/i;
const ACCEPT = /\b(accept|agree|allow|consent|ok|okay|got\s+it|understood)\b/i;
// "consent" is left out: it is a noun in settings labels such as "Manage consent".
const ACCEPTS_ITSELF = /\b(accept|agree|allow|ok|okay|got\s+it|understood)\b/i;

// A closed list, so "Save and accept" or "Confirm purchase" never reads as saving choices.
const SAVE_CHOICES =
  /^(save|confirm|apply)(\s+(my|your))?(\s+(choices|preferences|settings|selections?|consent))?(\s*(&|and)\s*(close|exit))?$/i;

const opensSettings = (label: string) => MANAGE.test(label) && !ACCEPTS_ITSELF.test(label);
const declines = (c: ConsentControl) => REJECT.test(c.label) || NECESSARY_ONLY.test(c.label.trim());
// Bypasses mayClick's save and submit refusals, so it is only ever offered in a panel Bob opened.
const savesChoices = (c: ConsentControl) =>
  !c.link && SAVE_CHOICES.test(c.label.trim()) && !ACCEPTS_ITSELF.test(c.label);

/**
 * The control that clears a consent banner while consenting to as little as possible: a decline
 * choice, else a plain close, else the banner's settings (where a decline often hides), else
 * accept only when the banner offers no way to decline and is not a settings panel. In a settings
 * panel Bob opened himself that offers no decline, it saves the choices as they stand (optional
 * cookies stay off); it never accepts there.
 */
export function chooseConsentControl(
  controls: readonly ConsentControl[],
  openedSettings = false
): ConsentControl | undefined {
  const allowed = controls.filter(mayClick);
  const fallback = () => {
    if (openedSettings) return controls.some(declines) ? undefined : controls.find(savesChoices);
    if (controls.some(savesChoices)) return undefined;
    return (
      allowed.find(c => opensSettings(c.label)) ??
      (controls.some(declines) ? undefined : allowed.find(c => ACCEPT.test(c.label)))
    );
  };
  return (
    allowed.find(c => REJECT.test(c.label)) ??
    allowed.find(c => NECESSARY_ONLY.test(c.label.trim())) ??
    allowed.find(c => DISMISS.test(c.label.trim())) ??
    fallback()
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
    const openedSettings = clicked.some(opensSettings);
    const choice = chooseConsentControl(parsed.data, openedSettings);
    if (!choice) break;
    if ((await attempt(() => page.click(choice.ref), signal)) === undefined) break;
    clicked.push(choice.label);
    await sleep(bounds.pauseMs, signal);
  }
  return clicked;
}
