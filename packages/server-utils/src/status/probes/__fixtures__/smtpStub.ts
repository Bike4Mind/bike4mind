import net from 'node:net';

export interface SmtpStubOptions {
  /** Credentials the server accepts; absent means it advertises no AUTH, like an open relay. */
  credentials?: { username: string; password: string };
  /** Never answers the greeting. */
  silent?: boolean;
}

export interface SmtpStub {
  port: number;
  /** Every command line the client sent, in order. */
  commands: string[];
  /** Connections accepted so far, and how many of them have ended. */
  connections(): number;
  ended(): number;
  close(): Promise<void>;
}

const plain = (username: string, password: string) => Buffer.from(`\0${username}\0${password}`).toString('base64');

/** Just enough SMTP for a verify: greeting, EHLO, AUTH PLAIN, QUIT. It never accepts a message. */
export async function startSmtpStub(options: SmtpStubOptions = {}): Promise<SmtpStub> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  let ended = 0;
  const expected = options.credentials && plain(options.credentials.username, options.credentials.password);

  const server = net.createServer(socket => {
    sockets.add(socket);
    accepted += 1;
    socket.on('close', () => {
      sockets.delete(socket);
      ended += 1;
    });
    socket.on('error', () => undefined);
    if (options.silent) return;
    let awaitingToken = false;
    let buffer = '';
    const reply = (line: string) => socket.write(`${line}\r\n`);
    const authenticate = (token: string) =>
      token === expected ? reply('235 2.7.0 Authenticated') : reply('535 5.7.8 Rejected');

    reply('220 stub.test ESMTP ready');
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let end: number;
      while ((end = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        commands.push(line);
        if (awaitingToken) {
          awaitingToken = false;
          authenticate(line);
        } else if (/^EHLO /i.test(line)) {
          if (expected) {
            socket.write('250-stub.test\r\n250 AUTH PLAIN\r\n');
          } else {
            reply('250 stub.test');
          }
        } else if (/^AUTH PLAIN$/i.test(line)) {
          awaitingToken = true;
          reply('334 ');
        } else if (/^AUTH PLAIN /i.test(line)) {
          authenticate(line.slice('AUTH PLAIN '.length));
        } else if (/^QUIT/i.test(line)) {
          socket.end('221 Bye\r\n');
        } else {
          reply('250 OK');
        }
      }
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    port,
    commands,
    connections: () => accepted,
    ended: () => ended,
    close: () =>
      new Promise<void>(resolve => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
