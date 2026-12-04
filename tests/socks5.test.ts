import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { runLmspeedAudit } from '../src/compat/lmspeed.js';
import { connectSocks5, parseSocks5Proxy } from '../src/protocols/socks5.js';
import { createAuditTransport } from '../src/protocols/transport.js';
import { close, ipv4Target, listen, socksRelay } from './socks5-relay.js';

const certificate = readFileSync(
  new URL('./fixtures/localhost-cert.pem', import.meta.url),
  'utf8'
);
const key = readFileSync(
  new URL('./fixtures/localhost-key.pem', import.meta.url)
);

it('user receives HTTP responses through a fragmented SOCKS5 handshake with decoded credentials', async () => {
  // Given an HTTP service reachable through an authenticated SOCKS5 tunnel.
  const upstream = httpServer((request, response) => {
    response.end(`${request.headers.host}${request.url}`);
  });
  const port = await listen(upstream);
  const proxy = await socksRelay({
    targets: new Map([[ipv4Target('127.0.0.1', 18080), port]]),
    credentials: Buffer.from('\x01\x03a@b\x04p:ss', 'ascii'),
    fragment: true,
  });
  const proxyUrl = proxy.url.replace('socks5://', 'socks5h://a%40b:p%3Ass@');
  const transport = createAuditTransport({
    networkPolicy: 'local',
    proxyUrl,
  });
  try {
    // When the user requests the service by its original host and port.
    const response = await transport.fetch('http://127.0.0.1:18080/probe');
    // Then the endpoint receives the original Host header through the proxy.
    expect(await response.text()).toBe('127.0.0.1:18080/probe');
  } finally {
    transport.close();
    await proxy.close();
    await close(upstream);
  }
});

it('user sees proxy refusal and time limits without falling back to a direct HTTP connection', async () => {
  // Given an otherwise reachable service and proxies that refuse or stall.
  const upstream = httpServer((_request, response) => response.end('direct'));
  const port = await listen(upstream);
  const refused = await socksRelay({});
  const stalled = await socksRelay({ stall: true });
  const url = `http://127.0.0.1:${port}`;
  const reject = createAuditTransport({
    networkPolicy: 'local',
    proxyUrl: refused.url,
  });
  const timeout = createAuditTransport({
    networkPolicy: 'local',
    limits: { maxRequestDurationMs: 150 },
    proxyUrl: stalled.url,
  });
  try {
    // When the user audits the service with each proxy.
    await expect(reject.fetch(url)).rejects.toThrow('SOCKS5 CONNECT refused');
    await expect(timeout.fetch(url)).rejects.toThrow('Audit request timed out');
    // Then cancellation closes the stalled tunnel.
    await stalled.greeted;
    await stalled.closed;
  } finally {
    reject.close();
    timeout.close();
    await refused.close();
    await stalled.close();
    await close(upstream);
  }
});

it('user receives HTTPS over SOCKS5 with the original SNI and certificate identity', async () => {
  // Given a trusted localhost certificate and IPv4/IPv6 routes mapped to the same TLS service.
  const upstream = httpsServer(
    { key, cert: certificate },
    (request, response) => response.end(request.headers.host)
  );
  const sni = once(upstream, 'secureConnection');
  const port = await listen(upstream);
  const ipv6 = '05010004' + '00000000000000000000000000000001' + '20fb';
  const proxy = await socksRelay({
    targets: new Map([
      [ipv4Target('127.0.0.1', 8443), port],
      [ipv6, port],
    ]),
    reply: Buffer.from('05000004000000000000000000000000000000000000', 'hex'),
  });
  try {
    // When an SDK process trusts the fixture and uses the proxy for a name and a mismatched IP.
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
        import { runAudit } from './src/index.ts';
        import { createAuditTransport } from './src/protocols/transport.ts';
        const options = { networkPolicy: 'local', proxyUrl: process.env.TEST_SOCKS_URL };
        const transport = createAuditTransport(options);
        try {
          const response = await transport.fetch('https://localhost:8443');
          console.log(await response.text());
          try {
            await transport.fetch('https://[::1]:8443');
          } catch (error) {
            console.log(error.code);
          }
          const report = await runAudit({
            target: { baseUrl: 'https://[::1]:8443', modelId: 'test-model' },
            apiKey: 'test-key',
            probes: ['infrastructure_recon'],
          }, options);
          const probe = report.probes[0].checks.find(({ id }) => id === 'tls_certificate');
          console.log(probe.observations.authorized, probe.observations.authorizationError);
        } finally {
          transport.close();
        }
      `,
      ],
      {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          ...process.env,
          NODE_EXTRA_CA_CERTS: fileURLToPath(
            new URL('./fixtures/localhost-cert.pem', import.meta.url)
          ),
          TEST_SOCKS_URL: proxy.url,
        },
        timeout: 4000,
      }
    );
    const [socket] = await sni;
    // Then both HTTPS and certificate inspection check the requested identity.
    expect(socket.servername).toBe('localhost');
    expect(stdout.trim().split('\n')).toEqual([
      'localhost:8443',
      'ERR_TLS_CERT_ALTNAME_INVALID',
      'false ERR_TLS_CERT_ALTNAME_INVALID',
    ]);
  } finally {
    await proxy.close();
    await close(upstream);
  }
});

it('user collects TLS certificate and WHOIS evidence through the compatibility SDK and SOCKS5', async () => {
  // Given TLS and WHOIS servers only reachable at the requested ports through the proxy.
  const tls = httpsServer({ key, cert: certificate }, (_request, response) =>
    response.end()
  );
  const whois = createServer((socket) =>
    socket.once('data', (data) => {
      if (data.toString() === '127.0.0.1\r\n')
        socket.end('Registrar: Local Registry\r\n');
      else socket.end('No matching domain\r\n');
    })
  );
  const tlsPort = await listen(tls);
  const whoisPort = await listen(whois);
  const proxy = await socksRelay({
    targets: new Map([
      [ipv4Target('127.0.0.1', 8443), tlsPort],
      [ipv4Target('127.0.0.1', 43), whoisPort],
    ]),
  });
  try {
    // When a compatibility client collects infrastructure evidence.
    const result = await runLmspeedAudit(
      {
        baseUrl: 'https://127.0.0.1:8443',
        modelId: 'test-model',
        apiKey: 'test-key',
      },
      {
        stepIds: ['infrastructure_recon'],
        networkPolicy: 'local',
        proxyUrl: proxy.url,
        infrastructure: { whoisServer: { host: '127.0.0.1', port: 43 } },
      }
    );
    // Then independent TLS and WHOIS checks both report the tunneled observations.
    const tests = result.steps[0]?.tests;
    expect(
      tests?.find((test) => test.id === 'tls_certificate')?.evidenceEn
    ).toContain('localhost');
    expect(
      tests?.find((test) => test.id === 'whois_lookup')?.evidenceEn
    ).toContain('Registrar: Local Registry');
  } finally {
    await proxy.close();
    await close(tls);
    await close(whois);
  }
});

it('user receives data coalesced with the CONNECT reply for a domain target', async () => {
  // Given a SOCKS5 reply using a bound domain name followed by application data in the same write.
  const proxy = await socksRelay({
    targets: new Map([
      [
        Buffer.from(
          '\x05\x01\x00\x03\x0bexample.org\x00\x50',
          'ascii'
        ).toString('hex'),
        0,
      ],
    ]),
    payload: 'first application bytes',
    reply: Buffer.from('\x05\x00\x00\x03\x03out\x00\x50', 'ascii'),
  });
  try {
    // When the client starts reading its tunneled stream after connecting.
    const socket = await connectSocks5(
      parseSocks5Proxy(proxy.url),
      'example.org',
      80
    );
    const data = once(socket, 'data');
    socket.resume();
    // Then the application receives every byte after the bound port.
    expect((await data)[0].toString()).toBe('first application bytes');
    socket.destroy();
  } finally {
    await proxy.close();
  }
});

it.each([
  'http://proxy-user:proxy-secret@localhost:1080',
  'socks5://proxy-user:proxy-secret@localhost',
  'socks5://proxy-user:proxy-secret@localhost:65536',
  'socks5://proxy-user:proxy-secret@-localhost:1080',
  'socks5://proxy-user:proxy-secret%ZZ@localhost:1080',
  'socks5://proxy-user@localhost:1080',
])(
  'user gets a credential-free error for invalid proxy configuration %#',
  (url) => {
    // Given a proxy URL with invalid connection or authentication settings.
    // When the user creates a transport.
    // Then only a generic configuration error is exposed.
    expect(() => createAuditTransport({ proxyUrl: url })).toThrow(
      /^Invalid SOCKS5 proxy URL$/
    );
  }
);

it('user sees rejected authentication without the proxy credentials', async () => {
  // Given a SOCKS5 proxy that rejects the supplied username and password.
  const proxy = await socksRelay({
    credentials: Buffer.from('\x01\x04name\x08password', 'ascii'),
    authReply: Buffer.from([1, 1]),
  });
  try {
    // When the user connects with credentials.
    // Then the failure is reported without credentials and closes the socket.
    const url = proxy.url.replace('://', '://name:password@');
    await expect(
      connectSocks5(parseSocks5Proxy(url), 'example.org', 443)
    ).rejects.toThrow(/^SOCKS5 proxy authentication failed$/);
    await proxy.closed;
  } finally {
    await proxy.close();
  }
});

it.each(['abort', 'timeout'])(
  'user closes an incomplete SOCKS5 handshake on %s',
  async (mode) => {
    // Given a proxy that receives the greeting but does not select a method.
    const proxy = await socksRelay({ stall: true });
    const controller = new AbortController();
    try {
      // When the client cancels or the handshake deadline expires.
      const tunnel = connectSocks5(
        parseSocks5Proxy(proxy.url),
        '::ffff:192.0.2.9',
        43,
        {
          signal: controller.signal,
          timeoutMs: mode === 'timeout' ? 200 : 2000,
        }
      );
      const rejected = expect(tunnel).rejects.toThrow(
        mode === 'abort'
          ? 'SOCKS5 connection aborted'
          : 'SOCKS5 handshake timed out'
      );
      await proxy.greeted;
      if (mode === 'abort') controller.abort();
      // Then the promise rejects and the proxy sees its connection close.
      await rejected;
      await proxy.closed;
    } finally {
      await proxy.close();
    }
  }
);

it('user cannot send a private target to the proxy under the public audit policy', async () => {
  // Given a hosted audit policy and a proxy that would accept the target.
  const proxy = await socksRelay({ payload: 'unexpected' });
  const transport = createAuditTransport({ proxyUrl: proxy.url });
  try {
    // When the user provides a loopback endpoint.
    // Then validation rejects it before a request is charged.
    await expect(transport.fetch('https://127.0.0.1')).rejects.toThrow(
      'private or reserved address'
    );
    expect(transport.usage.requests).toBe(0);
  } finally {
    transport.close();
    await proxy.close();
  }
});

it('user keeps redirect and response limits on proxied HTTP requests', async () => {
  // Given an endpoint that either redirects or returns a body over the audit limit.
  const upstream = httpServer((request, response) => {
    if (request.url === '/redirect') {
      response.writeHead(302, { location: '/large' }).end();
    } else {
      response.end('x'.repeat(128));
    }
  });
  const port = await listen(upstream);
  const proxy = await socksRelay({
    targets: new Map([[ipv4Target('127.0.0.1', 80), port]]),
  });
  const transport = createAuditTransport({
    proxyUrl: proxy.url,
    networkPolicy: 'local',
    limits: { maxResponseBytes: 64 },
  });
  try {
    // When the user requests both paths through the same transport.
    const redirect = transport.fetch('http://127.0.0.1/redirect');
    const large = transport.fetch('http://127.0.0.1/large');
    // Then the audit rejects both responses and charges only the two original requests.
    await Promise.all([
      expect(redirect).rejects.toThrow('Audit redirects are disabled'),
      expect(large).rejects.toThrow('Audit response byte budget exceeded'),
    ]);
    expect(transport.usage.requests).toBe(2);
  } finally {
    transport.close();
    await proxy.close();
    await close(upstream);
  }
});
