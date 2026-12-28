/* global document, window, localStorage, fetch */
// A plain page that speaks the host's messages, for driving the place without the server's own.
const log = document.querySelector('#log');
const say = (kind, fields = {}) => window.parent.postMessage({ town: 1, kind, ...fields }, '*');
const note = text => {
  log.textContent += `${text}\n`;
};

const get = path => say('request', { id: path, method: 'GET', path });

const list = (kind, items, { label, open }) =>
  document.querySelector(`#${kind}`).replaceChildren(
    ...items.map(item => {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.textContent = label(item);
      button.onclick = () => open(item);
      row.append(button);
      return row;
    })
  );
const openSession = ({ id }) => say('open-session', { sessionId: id });
const shown = {
  sessions: { label: session => `${session.title} (${session.state})`, open: openSession },
  chats: { label: chat => chat.title, open: openSession },
  artifacts: {
    label: artifact => `${artifact.title} (${artifact.type})`,
    open: ({ id }) => say('open-artifact', { artifactId: id }),
  },
};

const held = { sessions: [], chats: [], artifacts: [] };
/** This page has no place for an artifact made outside a conversation, so both answers can be seen. */
const focusOn = ({ id, target }) => {
  const kind = `${target.type}s`;
  const at = held[kind]?.findIndex(item => item.id === target.id && item.sessionId !== null) ?? -1;
  for (const button of document.querySelectorAll('li button')) button.removeAttribute('aria-current');
  if (at >= 0) document.querySelectorAll(`#${kind} button`)[at].setAttribute('aria-current', 'true');
  say('focused', { id, found: at >= 0 });
};

window.addEventListener('message', event => {
  if (event.source !== window.parent || event.data?.town !== 1) return;
  const { kind, ...rest } = event.data;
  delete rest.town;
  const show = shown[kind];
  if (show) {
    held[kind] = rest[kind];
    list(kind, rest[kind], show);
  }
  if (kind === 'focus') focusOn(rest);
  if (kind === 'portrait' && rest.dataUrl) document.querySelector('#portrait').src = rest.dataUrl;
  note(`${kind} ${JSON.stringify(rest)}`);
  if (kind !== 'init' || rest.visible !== true || window.asked) return;
  window.asked = true;
  for (const path of [
    '/api/premium-tavern/quests',
    '/api/settings/fetch',
    '/api/users/me',
    '/api/premium-tavern/..%2fusers',
  ])
    get(path);
  for (const login of ['octocat', 'not a login']) say('portrait', { id: login, login });
});

document.querySelector('#form').addEventListener('submit', event => {
  event.preventDefault();
  document.querySelector('#submitted').textContent = 'submitted';
});

document.querySelector('#connectors').onclick = () => say('open-connectors');

const probe = (name, read) => {
  try {
    note(`${name}: ${read()}`);
  } catch (error) {
    note(`${name}: blocked (${error.name})`);
  }
};
probe('parent bridge', () => typeof window.parent.b4m);
probe('own bridge', () => typeof window.b4m);
probe('storage before', () => localStorage.getItem('mark'));
localStorage.setItem('mark', 'set');
fetch('https://example.invalid/').then(
  () => note('remote fetch: allowed'),
  () => note('remote fetch: blocked')
);
say('ready');
