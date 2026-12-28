/**
 * Page scripts the app_* tools add to the browser tools' own (../browser/pageScripts.ts), which
 * snapshot, click and fill by the same `data-b4m-ref` numbers. Plain JavaScript source for the same
 * reason as those: covered by appPageScripts.test.ts under jsdom.
 */

/** The request an approval control answers, as the prompt words it. */
export type ApprovalAnswer = { request: string; requestId?: string };

/** What INSPECT_REF learns about one element before the tool acts on it. */
export type RefInspection =
  | { exists: false }
  | {
      exists: true;
      ref: string | null;
      /** The element's own words, for the result and the card. */
      label: string;
      /** A password, one-time-code, PIN or card-security field, which the agent never types into. */
      secret: boolean;
      /**
       * The surface an ancestor marked `data-agent-no-drive` names: one that runs a command as the user
       * with no approval to answer (Desktop's terminal and MCP server settings). Never clicked or typed in.
       */
      noDrive: string | null;
      /** Set when the element answers the app's own permission prompt. Asked of the user in Ask mode and Full access, and in Approve for me when a rule or the floor holds it. */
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
 * SceneDialogue.tsx), an alert dialog, or a control whose words are an approval answer.
 * Ordinary dialogs also contain setup and navigation, so a dialog alone is not a consent signal.
 * A surface that runs commands with no approval at all is marked `data-agent-no-drive`
 * instead (TerminalView.tsx, McpServersSettings.tsx): there is nothing to ask about, so it is refused.
 */
export const INSPECT_REF = String.raw`function (ref) {
  function clean(value) { return (value || '').replace(/\s+/g, ' ').trim(); }
  function attr(node, name) { return (node.getAttribute(name) || '').toLowerCase(); }
  // confirmPassword -> confirm-password, so a camelCase name meets SECRET_NAMES' word boundaries.
  function nameWords(node, name) { return (node.getAttribute(name) || '').replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase(); }
  // closest() stops at a shadow root; a web component's button still sits inside the page's own card.
  function closestAcross(node, selector) {
    while (node) {
      var found = node.closest(selector);
      if (found) return found;
      var root = node.getRootNode();
      node = root && root.host ? root.host : null;
    }
    return null;
  }
  function words(node) {
    // A button-like input is labelled by its value; any other field's value is what was typed, never a label.
    if (node.tagName === 'INPUT') {
      var buttonLike = /^(submit|button|image|reset)$/.test(attr(node, 'type'));
      return clean((buttonLike && node.value) || node.getAttribute('aria-label'));
    }
    return clean(node.innerText || node.textContent || node.getAttribute('aria-label'));
  }
  var CONTROLS = 'button,[role=button],[role=menuitem],a,input[type=submit],input[type=button],input[type=image]';
  var ANSWER_WORDS = /^(allow|approve|always|deny|reject|don.t allow|let it|ok|okay|yes|continue|accept|trust|grant|confirm|go ahead)\b/i;
  var DESTRUCTIVE_WORDS = /^(delete|remove|publish|discard)\b/i;
  var SECRET_NAMES = /(^|[^a-z0-9])(otp|pin|pincode|passcode|password|passwd|cvv|cvc|cc-[a-z-]+|security-code)([^a-z0-9]|$)/;
  var ALERT_DIALOG = '[role=alertdialog]';
  var DIALOG = '[role=dialog],dialog,' + ALERT_DIALOG;
  var FRAMES = /^(IFRAME|FRAME|OBJECT|EMBED)$/;
  function approvalOf(node) {
    var marked = closestAcross(node, '[data-agent-approval]');
    var control = closestAcross(node, CONTROLS);
    var alert = control && closestAcross(control, ALERT_DIALOG);
    var label = control ? words(control) : '';
    var destructive = DESTRUCTIVE_WORDS.test(label) && closestAcross(control, DIALOG);
    if (!marked && !alert && !destructive && !ANSWER_WORDS.test(label)) return null;
    var holder = marked || alert || destructive || closestAcross(control, DIALOG + ',section,article,li,form') || control.parentElement;
    var request = marked ? marked.getAttribute('data-agent-approval') : '';
    if (!request && holder) request = clean(holder.innerText || holder.textContent);
    var requestId = marked && marked.getAttribute('data-agent-approval-id');
    var answer = { request: clean(request).slice(0, 600) };
    if (requestId) answer.requestId = requestId;
    return answer;
  }
  var el = ref === null ? (document.activeElement || document.body) : document.querySelector('[data-b4m-ref="' + ref + '"]');
  if (!el) return { exists: false };
  while (ref === null && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  var label = clean(words(el) || el.getAttribute('placeholder') || el.tagName.toLowerCase()).slice(0, 80);
  var editable = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable || attr(el, 'contenteditable') === 'true';
  var secret = editable && (
    attr(el, 'type') === 'password' ||
    /one-time-code|current-password|new-password|cc-/.test(attr(el, 'autocomplete')) ||
    SECRET_NAMES.test(nameWords(el, 'name')) || SECRET_NAMES.test(nameWords(el, 'id'))
  );
  var guarded = closestAcross(el, '[data-agent-no-drive]');
  var noDrive = guarded ? clean(guarded.getAttribute('data-agent-no-drive')) || label : null;
  var approval = approvalOf(el);
  // Focus inside an embedded frame cannot be read from here, so a key sent there is asked of the user.
  if (!approval && ref === null && FRAMES.test(el.tagName)) {
    approval = { request: 'A key press inside an embedded frame the agent cannot read: ' + label };
  }
  if (approval && !approval.request) approval.request = label;
  var submitApproval = null;
  var button = el.matches('button,input[type=submit],input[type=button],input[type=image],input[type=reset]');
  var submitter = !button && el.form && el.form.querySelector('button:not([type]),button[type=submit],input[type=submit],input[type=image]');
  if (submitter) {
    var answers = approvalOf(submitter);
    if (answers) {
      answers.request = answers.request || words(submitter);
      answers.label = words(submitter).slice(0, 80);
      submitApproval = answers;
    }
  } else if (editable && !el.form) {
    // An alert dialog can accept Enter without a form or a submit button.
    var alert = closestAcross(el, ALERT_DIALOG);
    if (alert) submitApproval = { request: clean(alert.innerText || alert.textContent).slice(0, 600), label: 'Enter' };
  }
  return { exists: true, ref: el.getAttribute('data-b4m-ref'), label: label, secret: secret, noDrive: noDrive, approval: approval, submitApproval: submitApproval };
}`;
