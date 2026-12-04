import { addAbortListener } from 'node:events';
import { createConnection, isIP } from 'node:net';
import { domainToASCII } from 'node:url';

function domainName(name: string) {
  const ascii = domainToASCII(name);
  if (
    ascii.length > 253 ||
    !ascii
      .replace(/\.$/, '')
      .split('.')
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  )
    throw new Error('Invalid SOCKS5 hostname');
  return ascii;
}

export function parseSocks5Proxy(value: string) {
  try {
    const url = new URL(value);
    const port = Number(url.port);
    if (
      !['socks5:', 'socks5h:'].includes(url.protocol) ||
      !port ||
      (url.pathname !== '' && url.pathname !== '/') ||
      url.search ||
      url.hash
    )
      throw new Error();
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const hostname = isIP(host) ? host : domainName(host);
    const username = Buffer.from(decodeURIComponent(url.username));
    const password = Buffer.from(decodeURIComponent(url.password));
    if (username.length || password.length) {
      if (
        !username.length ||
        !password.length ||
        username.length > 255 ||
        password.length > 255
      )
        throw new Error();
      return { hostname, port, credentials: { username, password } };
    }
    return { hostname, port };
  } catch {
    // URL and decoding errors may carry the original input.
    throw new Error('Invalid SOCKS5 proxy URL');
  }
}

function encodeAddress(target: string): Buffer {
  const address = target.replace(/^\[|\]$/g, '');
  switch (isIP(address)) {
    case 4:
      return Buffer.from([1, ...address.split('.').map(Number)]);
    case 6: {
      if (address.includes('%')) throw new Error('Invalid SOCKS5 IPv6 target');
      // WHATWG URL normalization handles embedded IPv4 and canonicalizes IPv6.
      const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
      const [left, right] = canonical.split('::');
      const head = left ? left.split(':') : [];
      const tail = right ? right.split(':') : [];
      const words =
        right === undefined
          ? head
          : [
              ...head,
              ...Array<string>(8 - head.length - tail.length).fill('0'),
              ...tail,
            ];
      const encoded = Buffer.alloc(17);
      encoded[0] = 4;
      words.forEach((word, index) => {
        encoded.writeUInt16BE(Number.parseInt(word, 16), 1 + index * 2);
      });
      return encoded;
    }
    default: {
      const name = Buffer.from(domainName(address));
      return Buffer.concat([Buffer.from([3, name.length]), name]);
    }
  }
}

export async function connectSocks5(
  proxy: ReturnType<typeof parseSocks5Proxy>,
  target: string,
  port: number,
  {
    signal,
    timeoutMs = 10_000,
  }: { signal?: AbortSignal; timeoutMs?: number } = {}
) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid SOCKS5 target port');
  if (signal?.aborted) throw new Error('SOCKS5 connection aborted');
  const address = encodeAddress(target);
  const socket = createConnection({ host: proxy.hostname, port: proxy.port });
  let buffered = Buffer.alloc(0);
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  const fail = (reason: string) => {
    failure ??= new Error(reason);
    wake?.();
    socket.destroy();
  };
  const onData = (chunk: Buffer) => {
    buffered = buffered.length
      ? Buffer.concat([buffered, chunk])
      : Buffer.from(chunk);
    wake?.();
  };
  const onError = () => fail('SOCKS5 proxy connection failed');
  const onClose = () => fail('SOCKS5 proxy closed during handshake');
  socket.on('data', onData);
  socket.on('error', onError);
  socket.once('close', onClose);
  const abort =
    signal && addAbortListener(signal, () => fail('SOCKS5 connection aborted'));
  const timeout = setTimeout(
    () => fail('SOCKS5 handshake timed out'),
    timeoutMs
  ).unref();

  async function read(size: number) {
    while (buffered.length < size && !failure) {
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
    if (failure) throw failure;
    const bytes = buffered.subarray(0, size);
    buffered = buffered.subarray(size);
    return bytes;
  }

  try {
    const credentials = proxy.credentials;
    const method = credentials ? 2 : 0;
    socket.write(Buffer.from([5, 1, method]));
    const [version, selected] = await read(2);
    if (version !== 5 || selected !== method)
      throw new Error('SOCKS5 proxy rejected the authentication method');
    if (credentials) {
      const { username, password } = credentials;
      socket.write(
        Buffer.concat([
          Buffer.from([1, username.length]),
          username,
          Buffer.from([password.length]),
          password,
        ])
      );
      const [authVersion, status] = await read(2);
      if (authVersion !== 1 || status !== 0)
        throw new Error('SOCKS5 proxy authentication failed');
    }
    socket.write(
      Buffer.concat([
        Buffer.from([5, 1, 0]),
        address,
        Buffer.from([port >> 8, port & 255]),
      ])
    );
    const [replyVersion, status, reserved, type] = await read(4);
    if (replyVersion !== 5 || reserved !== 0)
      throw new Error('Invalid SOCKS5 CONNECT reply');
    if (status !== 0)
      throw new Error(`SOCKS5 CONNECT refused (code ${status})`);
    switch (type) {
      case 1:
        await read(4 + 2);
        break;
      case 3: {
        const [length] = await read(1);
        if (!length) throw new Error('Invalid SOCKS5 reply address');
        await read(length + 2);
        break;
      }
      case 4:
        await read(16 + 2);
        break;
      default:
        throw new Error('Invalid SOCKS5 reply address type');
    }
    // The caller owns the paused tunnel and its cancellation after the handshake.
    socket.pause();
    if (buffered.length) socket.unshift(buffered);
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timeout);
    abort?.[Symbol.dispose]();
    socket.off('data', onData);
    socket.off('error', onError);
    socket.off('close', onClose);
  }
}
