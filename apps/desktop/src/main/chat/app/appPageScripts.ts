/**
 * Page scripts the app_* tools add to the browser tools' own (../browser/pageScripts.ts), which
 * snapshot, click and fill by the same `data-b4m-ref` numbers. Plain JavaScript source for the same
 * reason as those: covered by appPageScripts.test.ts under jsdom.
 */

/** The request an approval control answers, as the prompt words it. */
export type ApprovalAnswer = { request: string };

/** What INSPECT_REF learns about one element before the tool acts on it. */
export type RefInspection =
  | { exists: false }
  | {
      exists: true;
      /** The element's own words, for the result and the card. */
      label: string;
      /** A password, one-time-code, PIN or card-security field, which the agent never types into. */
      secret: boolean;
      /** Set when the element answers the app's own permission prompt. Asked of the user in every mode. */
      approval: ApprovalAnswer | null;
      /**
       * For a field in a form: what pressing Enter in it would answer, through the form's default
       * submit button. Null when there is no form, no submit button, or it answers nothing.
       */
      submitApproval: (ApprovalAnswer & { label: string }) | null;
    };

/**
 * (ref | null) => RefInspection. Null inspects the focused element, which a key press would hit.
 * Run with CdpSession.evaluateIsolated, so the page's own scripts cannot redefine what it reads.
 *
 * An approval control is recognised three ways: an ancestor marked `data-agent-approval` (Bike4Mind
 * Desktop marks its approval card and the scene view's dialogue; see ToolCallList.tsx and
 * SceneDialogue.tsx), any control inside a dialog, or a control whose words are an approval answer.
 * The last two catch apps that mark nothing, at the cost of sometimes asking for a button that only
 * looks like one.
 */
export const INSPECT_REF = String.raw`function (ref) {
  function clean(value) { return (value || '').replace(/\s+/g, ' ').trim(); }
  function attr(node, name) { return (node.getAttribute(name) || '').toLowerCase(); }
  function words(node) {
    // A button-like input is labelled by its value; any other field's value is what was typed, never a label.
    if (node.tagName === 'INPUT') {
      var buttonLike = /^(submit|button|image|reset)$/.test(attr(node, 'type'));
      return clean((buttonLike && node.value) || node.getAttribute('aria-label'));
    }
    return clean(node.innerText || node.textContent || node.getAttribute('aria-label'));
  }
  var CONTROLS = 'button,[role=button],[role=menuitem],a,input[type=submit],input[type=button],input[type=image]';
  var ANSWER_WORDS = /^(allow|approve|always|deny|reject|don.t allow|let it|ok|okay|yes|continue|accept|trust)\b/i;
  var SECRET_NAMES = /(^|[^a-z0-9])(otp|pin|pincode|passcode|password|passwd|cvv|cvc|cc-[a-z-]+|security-code)([^a-z0-9]|$)/;
  function approvalOf(node) {
    var marked = node.closest('[data-agent-approval]');
    var control = node.closest(CONTROLS);
    var inDialog = !!control && !!control.closest('[role=dialog],[role=alertdialog],dialog');
    if (!marked && !inDialog && !(control && ANSWER_WORDS.test(words(control)))) return null;
    var holder = marked || control.closest('[role=dialog],[role=alertdialog],dialog,section,article,li,form') || control.parentElement;
    var request = marked ? marked.getAttribute('data-agent-approval') : '';
    if (!request && holder) request = clean(holder.innerText || holder.textContent);
    return { request: clean(request).slice(0, 600) };
  }
  var el = ref === null ? (document.activeElement || document.body) : document.querySelector('[data-b4m-ref="' + ref + '"]');
  if (!el) return { exists: false };
  var label = clean(words(el) || el.getAttribute('placeholder') || el.tagName.toLowerCase()).slice(0, 80);
  var editable = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || attr(el, 'contenteditable') === 'true';
  var secret = editable && (
    attr(el, 'type') === 'password' ||
    /one-time-code|current-password|new-password|cc-/.test(attr(el, 'autocomplete')) ||
    SECRET_NAMES.test(attr(el, 'name')) || SECRET_NAMES.test(attr(el, 'id'))
  );
  var approval = approvalOf(el);
  if (approval && !approval.request) approval.request = label;
  var submitApproval = null;
  var submitter = el.form && el.form.querySelector('button:not([type]),button[type=submit],input[type=submit],input[type=image]');
  if (submitter) {
    var answers = approvalOf(submitter);
    if (answers) submitApproval = { request: answers.request || words(submitter), label: words(submitter).slice(0, 80) };
  }
  return { exists: true, label: label, secret: secret, approval: approval, submitApproval: submitApproval };
}`;
