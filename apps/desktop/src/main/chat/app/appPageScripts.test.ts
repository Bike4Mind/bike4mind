// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { pageCall } from '../browser/pageScripts';
import { INSPECT_REF, type RefInspection } from './appPageScripts';

// Indirect eval runs a script at global scope, as Runtime.evaluate does in the page.
const inPage = <T>(script: string): T => (0, eval)(script) as T;
const inspect = (ref: string | null): RefInspection => inPage<RefInspection>(pageCall(INSPECT_REF, ref));

describe('INSPECT_REF', () => {
  beforeEach(() => {
    inPage(`
      document.body.innerHTML =
        '<textarea data-b4m-ref="1" placeholder="Message"></textarea>' +
        '<input data-b4m-ref="2" type="password">' +
        '<input data-b4m-ref="3" autocomplete="one-time-code">' +
        '<div data-agent-approval="bash_execute: gh pr review 12 --comment">' +
        '  <p>Run this?</p><button data-b4m-ref="4">Allow once</button><button data-b4m-ref="5">Deny</button></div>' +
        '<section><p>Open the file?</p><button data-b4m-ref="6">Always allow</button></section>' +
        '<button data-b4m-ref="7">New chat</button>';
    `);
  });

  it('reports a plain control with its label and no approval', () => {
    expect(inspect('7')).toEqual({
      exists: true,
      label: 'New chat',
      ref: '7',
      secret: false,
      noDrive: null,
      approval: null,
      submitApproval: null,
    });
    expect(inspect('1')).toMatchObject({ exists: true, secret: false, approval: null });
  });

  it('names the no-drive surface a control or the focus sits in', () => {
    inPage(`
      document.body.innerHTML =
        '<div data-agent-no-drive="the terminal"><textarea data-b4m-ref="1"></textarea></div>' +
        '<section data-agent-no-drive=""><button data-b4m-ref="2">Save</button></section>' +
        '<button data-b4m-ref="3">Save</button>';
      document.querySelector('textarea').focus();
    `);
    expect(inspect('1')).toMatchObject({ noDrive: 'the terminal' });
    expect(inspect(null)).toMatchObject({ noDrive: 'the terminal' });
    // An unnamed marker still refuses, naming the control instead.
    expect(inspect('2')).toMatchObject({ noDrive: 'Save' });
    expect(inspect('3')).toMatchObject({ noDrive: null });
  });

  it('flags password and one-time-code fields as secret', () => {
    expect(inspect('2')).toMatchObject({ secret: true });
    expect(inspect('3')).toMatchObject({ secret: true });
  });

  it('quotes the request of a control inside a marked approval', () => {
    expect(inspect('4')).toMatchObject({ approval: { request: 'bash_execute: gh pr review 12 --comment' } });
    expect(inspect('5')).toMatchObject({ approval: { request: 'bash_execute: gh pr review 12 --comment' } });
  });

  it('treats an unmarked button worded as an approval answer as one, quoting its surroundings', () => {
    // jsdom has no innerText, so the words run together here where a browser would break the line.
    expect(inspect('6')).toMatchObject({
      approval: { request: expect.stringMatching(/^Open the file\?\s*Always allow$/) },
    });
  });

  it('inspects the focused element when no ref is given', () => {
    inPage(`document.querySelector('[data-b4m-ref="4"]').focus();`);
    expect(inspect(null)).toMatchObject({ approval: { request: 'bash_execute: gh pr review 12 --comment' } });
  });

  it('flags PIN, card and one-time-code fields by name or id, in textareas and editable regions too', () => {
    inPage(`
      document.body.innerHTML =
        '<input data-b4m-ref="1" name="otp">' +
        '<input data-b4m-ref="2" id="pin_code">' +
        '<input data-b4m-ref="3" autocomplete="cc-number">' +
        '<textarea data-b4m-ref="4" name="passcode"></textarea>' +
        '<div data-b4m-ref="5" contenteditable="true" id="card-cvv"></div>' +
        '<input data-b4m-ref="6" name="spinner-speed">' +
        '<input data-b4m-ref="7" type="password" value="hunter2">';
    `);
    for (const ref of ['1', '2', '3', '4', '5']) expect(inspect(ref)).toMatchObject({ secret: true });
    expect(inspect('6')).toMatchObject({ secret: false });
    // A typed value is never reported as the label.
    expect(inspect('7')).toMatchObject({ secret: true, label: 'input' });
  });

  it('treats submit inputs, common answer words and any control in a dialog as an answer', () => {
    inPage(`
      document.body.innerHTML =
        '<section><p>Trust this folder?</p><input data-b4m-ref="1" type="submit" value="Trust"></section>' +
        '<section><p>Continue?</p><button data-b4m-ref="2">OK</button></section>' +
        '<div role="dialog"><p>Share your screen?</p><button data-b4m-ref="3">Go ahead</button></div>' +
        '<button data-b4m-ref="4">Okta settings</button>';
    `);
    expect(inspect('1')).toMatchObject({ label: 'Trust', approval: { request: expect.stringContaining('Trust') } });
    expect(inspect('2')).toMatchObject({ approval: { request: expect.stringContaining('Continue?') } });
    expect(inspect('3')).toMatchObject({ approval: { request: expect.stringContaining('Share your screen?') } });
    expect(inspect('4')).toMatchObject({ approval: null });
  });

  it('lets dialog setup buttons share app access while still asking before the action', () => {
    inPage(`
      document.body.innerHTML =
        '<div role="dialog">' +
        '<button type="button" data-agent-dialog-setup data-b4m-ref="1">Generate locally (free)</button>' +
        '<button type="button" data-agent-dialog-setup data-b4m-ref="2">Use Bike4Mind credits</button>' +
        '<button data-agent-approval="Start directing this production" data-b4m-ref="3">Direct</button>' +
        '<button type="button" data-agent-dialog-setup data-agent-approval="Approve the request" data-b4m-ref="4">Run</button>' +
        '<button type="button" data-agent-dialog-setup data-b4m-ref="5">Allow once</button>' +
        '<button type="submit" data-agent-dialog-setup data-b4m-ref="6">Start run</button>' +
        '</div><div role="alertdialog"><button type="button" data-agent-dialog-setup data-b4m-ref="7">Run</button></div>';
    `);
    expect(inspect('1')).toMatchObject({ approval: null });
    expect(inspect('2')).toMatchObject({ approval: null });
    expect(inspect('3')).toMatchObject({ approval: { request: 'Start directing this production' } });
    expect(inspect('4')).toMatchObject({ approval: { request: 'Approve the request' } });
    for (const ref of ['5', '6', '7'])
      expect(inspect(ref), ref).toMatchObject({ approval: { request: expect.any(String) } });
  });

  it("reports what Enter in a field would answer through its form's default submit button", () => {
    inPage(`
      document.body.innerHTML =
        '<div data-agent-approval="delete_project: type the name to confirm">' +
        '<form><input data-b4m-ref="1"><button>Delete</button></form></div>' +
        '<form><input data-b4m-ref="2"><button>Search</button></form>';
    `);
    inPage(`document.querySelector('[data-agent-approval]').setAttribute('data-agent-approval-id', 'request-1');`);
    expect(inspect('1')).toMatchObject({
      approval: { requestId: 'request-1' },
      submitApproval: { request: 'delete_project: type the name to confirm', label: 'Delete', requestId: 'request-1' },
    });
    expect(inspect('2')).toMatchObject({ approval: null, submitApproval: null });
  });

  it('flags camelCase secret names', () => {
    inPage(`
      document.body.innerHTML =
        '<input data-b4m-ref="1" name="confirmPassword">' +
        '<input data-b4m-ref="2" id="otpCode">' +
        '<input data-b4m-ref="3" name="userPin">' +
        '<input data-b4m-ref="4" name="spinnerSpeed">';
    `);
    for (const ref of ['1', '2', '3']) expect(inspect(ref), ref).toMatchObject({ secret: true });
    expect(inspect('4')).toMatchObject({ secret: false });
  });

  it('follows focus into a shadow root, and finds the approval around its host', () => {
    inPage(`
      document.body.innerHTML = '<div data-agent-approval="mcp_add_server: uvx cad"><x-allow></x-allow></div>';
      var shadow = document.querySelector('x-allow').attachShadow({ mode: 'open' });
      shadow.innerHTML = '<button>Add server</button>';
      shadow.querySelector('button').focus();
    `);
    expect(inspect(null)).toMatchObject({ label: 'Add server', approval: { request: 'mcp_add_server: uvx cad' } });
  });

  it('asks about a key sent into an embedded frame, which cannot be read', () => {
    inPage(`
      document.body.innerHTML = '<iframe title="Sign in"></iframe>';
      document.querySelector('iframe').focus();
    `);
    expect(inspect(null)).toMatchObject({ approval: { request: expect.stringContaining('embedded frame') } });
  });

  it('treats Enter in a dialog field with no form as answering the dialog', () => {
    inPage(`
      document.body.innerHTML = '<div role="dialog"><p>Name the token to revoke</p><input data-b4m-ref="1"></div>';
    `);
    expect(inspect('1')).toMatchObject({
      approval: null,
      submitApproval: { request: expect.stringContaining('Name the token to revoke'), label: 'Enter' },
    });
  });

  it('says when the ref is gone', () => {
    expect(inspect('99')).toEqual({ exists: false });
  });
});
