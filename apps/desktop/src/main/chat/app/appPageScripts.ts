/**
 * Page scripts the app_* tools add to the browser tools' own (../browser/pageScripts.ts), which
 * snapshot, click and fill by the same `data-b4m-ref` numbers. Plain JavaScript source for the same
 * reason as those: covered by appPageScripts.test.ts under jsdom.
 */

/** What INSPECT_REF learns about one element before the tool acts on it. */
export type RefInspection =
  | { exists: false }
  | {
      exists: true;
      /** The element's own words, for the result and the card. */
      label: string;
      /** A password or one-time-code field, which the agent never types into. */
      secret: boolean;
      /**
       * Set when the element answers the app's own permission prompt: the request it answers,
       * as the prompt words it. Clicking one is asked of the user in every mode.
       */
      approval: { request: string } | null;
    };

/**
 * (ref | null) => RefInspection. Null inspects the focused element, which a key press would hit.
 *
 * An approval control is recognised two ways: an ancestor marked `data-agent-approval` (Bike4Mind
 * Desktop marks its approval card; see ToolCallList.tsx), or a button whose words are an approval
 * answer. The second catches apps that mark nothing, at the cost of sometimes asking for a button
 * that only looks like one.
 */
export const INSPECT_REF = String.raw`function (ref) {
  function clean(value) { return (value || '').replace(/\s+/g, ' ').trim(); }
  var el = ref === null ? (document.activeElement || document.body) : document.querySelector('[data-b4m-ref="' + ref + '"]');
  if (!el) return { exists: false };
  var label = clean(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName.toLowerCase()).slice(0, 80);
  var type = (el.getAttribute('type') || '').toLowerCase();
  var autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase();
  var secret = el.tagName === 'INPUT' && (type === 'password' || /one-time-code|current-password|new-password/.test(autocomplete));
  var marked = el.closest('[data-agent-approval]');
  var control = el.closest('button,[role=button],[role=menuitem],a');
  var answerWords = /^(allow|approve|always allow|allow once|allow (in|for) |always|deny|reject|don.t allow|yes,? allow|let it)/i;
  var looksLikeAnswer = !!control && answerWords.test(clean(control.innerText || control.textContent || control.getAttribute('aria-label')));
  var approval = null;
  if (marked || looksLikeAnswer) {
    var holder = marked || (control && control.closest('[role=dialog],[role=alertdialog],section,article,li,form')) || (control && control.parentElement);
    var request = marked ? marked.getAttribute('data-agent-approval') : '';
    if (!request && holder) request = clean(holder.innerText || holder.textContent);
    approval = { request: clean(request).slice(0, 600) || label };
  }
  return { exists: true, label: label, secret: secret, approval: approval };
}`;
