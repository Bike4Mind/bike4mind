/* global document, window, localStorage, fetch */
// A plain page that speaks the host's messages, for driving the place without the server's own.
const log = document.querySelector('#log');
const say = (kind, fields = {}) => window.parent.postMessage({ town: 1, kind, ...fields }, '*');
const note = text => {
  log.textContent += `${text}\n`;
};

const get = path => say('request', { id: path, method: 'GET', path });

window.addEventListener('message', event => {
  if (event.source !== window.parent || event.data?.town !== 1) return;
  const { kind, ...rest } = event.data;
  delete rest.town;
  if (kind === 'sessions') {
    document.querySelector('#sessions').replaceChildren(
      ...rest.sessions.map(session => {
        const row = document.createElement('li');
        const button = document.createElement('button');
        button.textContent = `${session.title} (${session.state})`;
        button.onclick = () => say('open-session', { sessionId: session.id });
        row.append(button);
        return row;
      })
    );
  }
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
});

document.querySelector('#form').addEventListener('submit', event => {
  event.preventDefault();
  document.querySelector('#submitted').textContent = 'submitted';
});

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
