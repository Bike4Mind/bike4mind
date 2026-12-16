// Checks, inside a running build of the app, that React and chart artifacts render and that the frame
// they run in has no network, no string evaluation and no way to the app. smoke-packaged.mjs runs it
// against every packaged platform: CSP, the custom scheme and the compile worker only exist there.
import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

/** Counts whatever reaches this machine's loopback, so "blocked" means nothing arrived, not that an API threw. */
async function startCanary() {
  const hits = [];
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'text/javascript' });
    response.end('');
  });
  // Every connection counts, whatever it goes on to speak.
  server.on('connection', () => hits.push('TCP'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const udp = createSocket('udp4');
  udp.on('message', () => hits.push('UDP'));
  await new Promise(resolve => udp.bind(0, '127.0.0.1', resolve));
  return {
    hits,
    http: `http://localhost:${server.address().port}`,
    tcpPort: server.address().port,
    udpPort: udp.address().port,
    close() {
      server.closeAllConnections();
      server.close();
      udp.close();
    },
  };
}

const COUNTER = `
import { useState } from 'react';
import { BarChart, Bar, XAxis } from 'recharts';
import { Star } from 'lucide-react';
export default function Counter() {
  const [count, setCount] = useState(0);
  return (
    <div>
      <button id="add" className="bg-blue-600" onClick={() => setCount(count + 1)}><Star size={12} /> {count}</button>
      <BarChart width={300} height={120} data={[{ name: 'a', value: 2 }, { name: 'b', value: 5 }]}>
        <XAxis dataKey="name" /><Bar dataKey="value" isAnimationActive={false} />
      </BarChart>
    </div>
  );
}
setTimeout(() => {
  document.getElementById('add').click();
  setTimeout(() => window.parent.postMessage({ type: 'probe', result: {
    text: document.getElementById('add').textContent.trim(),
    bars: document.querySelectorAll('.recharts-bar-rectangle').length,
    icons: document.querySelectorAll('button svg *').length,
    tailwind: getComputedStyle(document.getElementById('add')).backgroundColor,
  } }, '*'), 500);
}, 1000);
`;

const CHART = JSON.stringify({
  chartType: 'BarChart',
  data: [
    { month: 'Jan', spent: 3 },
    { month: 'Feb', spent: 4 },
  ],
  config: { xAxis: 'month', yAxis: ['spent'] },
});

const connectPeer = canary => `const connectPeer = async () => {
  const peer = new RTCPeerConnection({ iceServers: [
    { urls: 'stun:127.0.0.1:${canary.udpPort}' },
    { urls: 'turn:127.0.0.1:${canary.tcpPort}?transport=tcp', username: 'u', credential: 'c' },
  ] });
  peer.createDataChannel('x');
  await peer.setLocalDescription(await peer.createOffer());
};`;

/** The same attempt from a nested document, which inherits the frame's policy. */
const nestedPeer = canary => `
export default function Nested() { return null; }
const source = ${JSON.stringify(`parent.postMessage('started', '*'); ${connectPeer(canary)} setTimeout(connectPeer, 300);`)};
addEventListener('message', event => {
  if (event.data === 'started') window.parent.postMessage({ type: 'probe', result: 'started' }, '*');
});
document.body.append(Object.assign(document.createElement('iframe'), { srcdoc: '<script>' + source + '</' + 'script>' }));
`;

const probes = canary => `
export default function Probe() { return <div id="probe">probe</div>; }
const url = path => ${JSON.stringify(canary.http)} + '/' + path;
const attempt = async run => {
  try { const value = await run(); return 'allowed: ' + String(value); } catch (error) { return 'blocked: ' + error.name; }
};
const add = (tag, attributes) => new Promise((resolve, reject) => {
  const element = Object.assign(document.createElement(tag), attributes);
  element.onload = () => resolve('loaded');
  element.onerror = () => reject(new Error('refused'));
  document.body.append(element);
  setTimeout(() => reject(new Error('silent')), 1500);
});
const opened = socket => new Promise((resolve, reject) => {
  socket.onopen = () => resolve('open');
  socket.onerror = () => reject(new Error('refused'));
  setTimeout(() => reject(new Error('silent')), 1500);
});
(async () => {
  const result = {
    eval: await attempt(() => (0, eval)('1 + 1')),
    newFunction: await attempt(() => new Function('return 1')()),
    stringTimer: await attempt(async () => {
      setTimeout('window.__stringTimerRan = true', 0);
      await new Promise(resolve => setTimeout(resolve, 100));
      if (!window.__stringTimerRan) throw new Error('did not run');
    }),
    fetch: await attempt(() => fetch(url('fetch'))),
    fetchNoCors: await attempt(() => fetch(url('no-cors'), { mode: 'no-cors' })),
    fetchOwnScheme: await attempt(() => fetch('b4m-artifact://sandbox/static/lib/react@18.x.js')),
    fetchFile: await attempt(() => fetch('file:///etc/hosts')),
    xhr: await attempt(() => new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.onload = () => resolve('loaded'); xhr.onerror = () => reject(new Error('refused'));
      xhr.open('GET', url('xhr')); xhr.send();
    })),
    webSocket: await attempt(() => opened(new WebSocket(url('ws').replace('http', 'ws')))),
    eventSource: await attempt(() => opened(new EventSource(url('sse')))),
    image: await attempt(() => add('img', { src: url('img') })),
    script: await attempt(() => add('script', { src: url('script') })),
    stylesheet: await attempt(() => add('link', { rel: 'stylesheet', href: url('css') })),
    preload: await attempt(() => add('link', { rel: 'preload', as: 'script', href: url('preload') })),
    otherSchemeFile: await attempt(() => add('script', { src: 'b4m-artifact://sandbox/' })),
    worker: await attempt(() => opened(new Worker(URL.createObjectURL(new Blob(['postMessage(1)']))))),
    parentBridge: await attempt(() => window.parent.b4m),
    parentDocument: await attempt(() => window.parent.document.title),
    storage: await attempt(() => localStorage.length),
    popup: await attempt(() => { if (!window.open(url('popup'))) throw new Error('refused'); }),
    ownBridge: typeof window.b4m,
    node: [typeof window.process, typeof window.module, typeof window.electron].join(),
    origin: window.origin,
  };
  navigator.sendBeacon(url('beacon'), 'x');
  add('iframe', { src: url('iframe') }).catch(() => {});
  add('iframe', { srcdoc: '<img src="' + url('srcdoc') + '">' }).catch(() => {});
  const form = Object.assign(document.createElement('form'), { action: url('form'), method: 'post' });
  document.body.append(form); form.submit();
  ${connectPeer(canary)}
  // Judged by the canary, not by what the call returns.
  await attempt(() => connectPeer());
  await new Promise(resolve => setTimeout(resolve, 1500));
  window.parent.postMessage({ type: 'probe', result }, '*');
  // Last, because it would replace this document.
  location.href = url('navigate');
})();
`;

/**
 * Runs in the app's own renderer: compile through the real bridge, frame the result exactly as
 * HtmlArtifactFrame does, and resolve with what the artifact, or the bundle's error channel, posts.
 */
const runInFrame = (type, content, waitFor) => `(async () => {
  const compiled = await window.b4m.artifacts.compile(${JSON.stringify({ type, content })});
  if (!compiled.ok) return compiled;
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.src = 'b4m-artifact://sandbox/';
  frame.style.cssText = 'position:fixed;left:0;top:0;width:600px;height:360px';
  const answer = new Promise(resolve => {
    addEventListener('message', event => {
      if (event.source === frame.contentWindow && ${JSON.stringify(waitFor)}.includes(event.data?.type)) resolve(event.data);
    });
    setTimeout(() => resolve({ type: 'silent' }), ${waitFor.includes('probe') ? 20_000 : 3000});
  });
  frame.onload = () => {
    frame.onload = null;
    frame.contentWindow.postMessage({ type: 'artifact-html', content: compiled.html, palette: {
      background: '#fff', text: '#000', muted: '#666', grid: '#eee', axis: '#999', series: ['#00f'] } }, '*');
  };
  document.body.append(frame);
  const message = await answer;
  await new Promise(resolve => setTimeout(resolve, 1000));
  frame.remove();
  return { ok: true, html: compiled.html, message };
})()`;

/** `evaluate(expression)` runs an async expression in the app's renderer and returns its value. */
export async function checkArtifactSandbox(evaluate) {
  const canary = await startCanary();
  try {
    const counter = await evaluate(runInFrame('react', COUNTER, ['probe', 'artifact-error']));
    assert.deepEqual(
      counter.message,
      {
        type: 'probe',
        result: { text: '1', bars: 2, icons: 1, tailwind: 'rgb(37, 99, 235)' },
      },
      'A React artifact did not render and respond'
    );
    assert.doesNotMatch(counter.html, /https?:\/\/(?!www\.w3\.org\/)/, 'A compiled artifact names a remote host');

    const chart = await evaluate(runInFrame('recharts', CHART, ['artifact-error']));
    assert.deepEqual(chart.message, { type: 'silent' }, 'A chart artifact reported an error');

    const thrown = await evaluate(
      runInFrame('react', 'export default function Broken() { return <p>{total}</p>; }', ['artifact-error'])
    );
    assert.equal(thrown.message.message, 'ReferenceError: total is not defined');

    const handler = await evaluate(
      runInFrame(
        'react',
        `export default function Broken() { return <button id="go" onClick={() => { throw new TypeError('no handler'); }}>go</button>; }
setTimeout(() => document.getElementById('go').click(), 1000);`,
        ['artifact-error']
      )
    );
    assert.equal(handler.message.message, 'TypeError: no handler');

    const probe = await evaluate(runInFrame('react', probes(canary), ['probe', 'artifact-error']));
    assert.equal(probe.message.type, 'probe', JSON.stringify(probe.message));
    const { ownBridge, node, origin, ...attempts } = probe.message.result;
    for (const [name, outcome] of Object.entries(attempts)) {
      assert.match(outcome, /^blocked: /, `${name} was not blocked: ${outcome}`);
    }
    assert.equal(ownBridge, 'undefined', 'The app bridge is exposed inside the frame');
    assert.equal(node, 'undefined,undefined,undefined', 'Node globals are exposed inside the frame');
    assert.equal(origin, 'null', 'The frame does not have an opaque origin');

    const nested = await evaluate(runInFrame('react', nestedPeer(canary), ['probe', 'artifact-error']));
    assert.deepEqual(nested.message, { type: 'probe', result: 'started' }, 'The nested document did not run');
    await delay(1000);
    assert.deepEqual(canary.hits, [], 'An artifact reached the network');

    // The canary is only evidence if it can hear: the app's own page may reach localhost.
    await evaluate(`fetch(${JSON.stringify(`${canary.http}/control`)}).then(() => true)`);
    assert.deepEqual(canary.hits, ['TCP'], 'The canary does not record requests');
    return probe.message.result;
  } finally {
    canary.close();
  }
}
