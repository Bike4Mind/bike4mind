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
    expect(inspect('7')).toEqual({ exists: true, label: 'New chat', secret: false, approval: null });
    expect(inspect('1')).toMatchObject({ exists: true, secret: false, approval: null });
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

  it('says when the ref is gone', () => {
    expect(inspect('99')).toEqual({ exists: false });
  });
});
