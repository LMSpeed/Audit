import {
  type AddressInfo,
  createConnection,
  createServer,
  type Server,
  type Socket,
} from 'node:net';
import { setImmediate } from 'node:timers/promises';

export async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

export function close(server: Server) {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

export async function socksRelay(options: {
  targets?: Map<string, number>;
  credentials?: Buffer;
  reply?: Buffer;
  stall?: boolean;
  methodReply?: Buffer;
  authReply?: Buffer;
  payload?: string;
  fragment?: boolean;
}) {
  const sockets = new Set<Socket>();
  let markClosed!: () => void;
  let markGreeted!: () => void;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const greeted = new Promise<void>((resolve) => {
    markGreeted = resolve;
  });
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      markClosed();
    });
    const send = async (bytes: Buffer) => {
      if (options.fragment) {
        for (const byte of bytes.subarray(0, -1)) {
          socket.write(Buffer.from([byte]));
          await setImmediate();
        }
        socket.write(bytes.subarray(-1));
      } else {
        socket.write(bytes);
      }
    };
    const method = options.credentials ? 2 : 0;
    const greeting = Buffer.from([5, 1, method]);
    const stages = options.credentials
      ? [greeting, options.credentials]
      : [greeting];
    let buffered = Buffer.alloc(0);
    const onData = (data: Buffer) => {
      buffered = Buffer.concat([buffered, data]);
      const stage = stages[0];
      if (stage) {
        if (buffered.length < stage.length) return;
        if (!buffered.subarray(0, stage.length).equals(stage)) {
          socket.end(Buffer.from([method === 2 ? 1 : 5, 255]));
          return;
        }
        buffered = buffered.subarray(stage.length);
        stages.shift();
        if (stage === greeting) markGreeted();
        if (options.stall) return;
        void send(
          stage === greeting
            ? (options.methodReply ?? Buffer.from([5, method]))
            : (options.authReply ?? Buffer.from([1, 0]))
        );
        return;
      }
      const size =
        buffered[3] === 1
          ? 10
          : buffered[3] === 4
            ? 22
            : 7 + (buffered[4] ?? 0);
      if (buffered.length < size) return;
      const target = options.targets?.get(
        buffered.subarray(0, size).toString('hex')
      );
      socket.removeListener('data', onData);
      const reply =
        options.reply ?? Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
      if (
        options.payload !== undefined &&
        (target !== undefined || !options.targets)
      ) {
        void send(Buffer.concat([reply, Buffer.from(options.payload)]));
      } else if (target === undefined) {
        void send(options.reply ?? Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
      } else {
        const upstream = createConnection({ host: '127.0.0.1', port: target });
        socket.once('close', () => upstream.destroy());
        upstream.on('error', () => socket.destroy());
        upstream.once('connect', async () => {
          await send(reply);
          socket.pipe(upstream).pipe(socket);
        });
      }
    };
    socket.on('data', onData);
  });
  const port = await listen(server);
  return {
    url: `socks5://127.0.0.1:${port}`,
    greeted,
    closed,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await close(server);
    },
  };
}

export function ipv4Target(address: string, port: number) {
  return Buffer.from([
    5,
    1,
    0,
    1,
    ...address.split('.').map(Number),
    port >> 8,
    port & 255,
  ]).toString('hex');
}
