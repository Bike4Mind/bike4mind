import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JudgeConnection, type JudgeTiming } from './judgeConnection';

describe('JudgeConnection', () => {
  let server: http.Server;
  let url: string;
  let connections: number;
  let methods: string[];
  let connection: JudgeConnection;

  beforeEach(async () => {
    connections = 0;
    methods = [];
    server = http.createServer((request, response) => {
      methods.push(request.method ?? '');
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('ok');
    });
    server.keepAliveTimeout = 10_000;
    server.on('connection', () => (connections += 1));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ai/v1/completions`;
    connection = new JudgeConnection();
  });

  afterEach(async () => {
    connection.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const post = async (): Promise<JudgeTiming> => {
    const timing: JudgeTiming = {};
    await axios.post(
      url,
      { hello: 'world' },
      connection.requestOptions(update => Object.assign(timing, update))
    );
    return timing;
  };

  const warmed = async (): Promise<void> => {
    connection.warm(url);
    await expect.poll(() => methods.length).toBe(1);
    // Lets the warm-up's socket return to the pool before the judge asks for one.
    await new Promise(resolve => setTimeout(resolve, 20));
  };

  it('reuses the warmed socket: one connection, connect 0, the request sent over it', async () => {
    await warmed();
    const timing = await post();
    expect(connections).toBe(1);
    expect(methods).toEqual(['GET', 'POST']);
    expect(timing.connectMs).toBe(0);
    expect(timing.ttfbMs).toBeGreaterThanOrEqual(0);
  });

  it('measures a cold connect, then reuses that socket for the next call', async () => {
    const cold = await post();
    expect(cold.connectMs).toBeGreaterThanOrEqual(0);
    expect(cold.ttfbMs).toBeGreaterThanOrEqual(cold.connectMs ?? 0);
    const next = await post();
    expect(connections).toBe(1);
    expect(next.connectMs).toBe(0);
  });

  it('warms at most once inside the throttle window', async () => {
    connection.warm(url);
    connection.warm(url);
    await expect.poll(() => methods.length).toBe(1);
    connection.warm(url);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(methods).toEqual(['GET']);
  });

  it('a failed warm-up neither throws nor stops a later request', async () => {
    const dead = new JudgeConnection();
    expect(() => dead.warm('http://127.0.0.1:1/never')).not.toThrow();
    expect(() => dead.warm('not a url')).not.toThrow();
    expect(() => dead.warm('ftp://example.com/x')).not.toThrow();
    dead.destroy();
    const timing = await post();
    expect(timing.connectMs).toBeGreaterThanOrEqual(0);
    expect(connections).toBe(1);
  });
});
