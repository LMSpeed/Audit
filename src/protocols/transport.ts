import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity, connect as connectTls } from 'node:tls';
import type { AuditOptions } from '../schema/index.js';
import type { FetchCompletion } from './completion.js';
import { connectSocks5, parseSocks5Proxy } from './socks5.js';
import { createTokenUsageCounter } from './token-usage.js';

export function isPublicAddress(address: string) {
  const ip = address.toLowerCase().replace(/^::ffff:/, '');
  if (isIP(ip) === 4) {
    const [a = 0, b = 0, c = 0] = ip.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  return (
    isIP(ip) === 6 &&
    /^[23][0-9a-f]{3}:/.test(ip) &&
    !ip.startsWith('2001:db8:') &&
    !ip.startsWith('2002:')
  );
}
export async function validateTarget(
  value: string,
  policy: 'public' | 'local' = 'public',
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash)
    throw new Error(
      'Target URL must not contain credentials, query or fragment'
    );
  if (policy === 'public' && url.protocol !== 'https:')
    throw new Error('Hosted audit requires HTTPS');
  if (!['http:', 'https:'].includes(url.protocol))
    throw new Error('Unsupported target URL protocol');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await resolveAddresses(hostname, signal);
  if (
    !addresses.length ||
    (policy === 'public' &&
      addresses.some((entry) => !isPublicAddress(entry.address)))
  )
    throw new Error('Audit target resolves to a private or reserved address');
  return { url, address: addresses[0]!.address };
}

function resolveAddresses(hostname: string, signal?: AbortSignal) {
  const addresses = lookup(hostname, { all: true });
  if (!signal) return addresses;
  return new Promise<Awaited<typeof addresses>>((resolve, reject) => {
    const abort = addAbortListener(signal, () => reject(signal.reason));
    void addresses.then(resolve, reject).finally(() => abort[Symbol.dispose]());
  });
}

export function createAuditTransport(options: AuditOptions) {
  const proxy =
    options.proxyUrl === undefined
      ? undefined
      : parseSocks5Proxy(options.proxyUrl);
  const usage = { requests: 0, inputTokensEstimated: 0 };
  const tokens = createTokenUsageCounter();
  const maxRequests = options.limits?.maxRequests ?? 200;
  const maxInputTokens = options.limits?.maxInputTokens ?? 4_000_000;
  const maxResponseBytes = options.limits?.maxResponseBytes ?? 4_000_000;
  const maxDuration = options.limits?.maxDurationMs ?? 600_000;
  const maxRequestDuration = options.limits?.maxRequestDurationMs;
  for (const value of [
    maxRequests,
    maxInputTokens,
    maxResponseBytes,
    maxDuration,
  ])
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error('Audit limits must be positive safe integers');
  if (
    maxRequestDuration !== undefined &&
    (!Number.isSafeInteger(maxRequestDuration) ||
      maxRequestDuration < 1 ||
      maxRequestDuration > 2_147_483_647)
  )
    throw new Error(
      'Request duration limit must be between 1 and 2147483647 milliseconds'
    );
  const controller = new AbortController();
  const deadline = setTimeout(
    () => controller.abort(new Error('Audit duration budget exceeded')),
    maxDuration
  );
  deadline.unref();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const reserveRequest = () => {
    signal.throwIfAborted();
    if (usage.requests >= maxRequests)
      throw new Error('Audit request budget exceeded');
    usage.requests++;
  };
  const fetch: FetchCompletion = async (input, init = {}) => {
    const requestSignal = init.signal
      ? AbortSignal.any([signal, init.signal])
      : signal;
    requestSignal.throwIfAborted();
    const body = typeof init.body === 'string' ? init.body : '';
    const estimated = Math.ceil(body.length / 4);
    if (
      usage.requests >= maxRequests ||
      usage.inputTokensEstimated + estimated > maxInputTokens
    )
      throw new Error('Audit request or input token budget exceeded');
    const { url, address } = await validateTarget(
      String(input),
      options.networkPolicy,
      requestSignal
    );
    requestSignal.throwIfAborted();
    if (
      usage.requests >= maxRequests ||
      usage.inputTokensEstimated + estimated > maxInputTokens
    )
      throw new Error('Audit request or input token budget exceeded');
    usage.requests++;
    usage.inputTokensEstimated += estimated;
    const recordTokens = tokens.begin(url, init.method ?? 'GET');
    const secure = url.protocol === 'https:';
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const tlsOptions = {
      servername: isIP(hostname) ? undefined : hostname,
      checkServerIdentity: (
        _host: string,
        cert: Parameters<typeof checkServerIdentity>[1]
      ) => checkServerIdentity(hostname, cert),
    };
    const tunnel = proxy
      ? await connectSocks5(
          proxy,
          address,
          Number(url.port || (secure ? 443 : 80)),
          { signal: requestSignal }
        ).catch((error: unknown) => {
          requestSignal.throwIfAborted();
          throw error;
        })
      : undefined;
    return new Promise<Response>((resolve, reject) => {
      requestSignal.throwIfAborted();
      const request = (secure ? httpsRequest : httpRequest)(
        {
          hostname: address,
          port: url.port || undefined,
          method: init.method ?? 'GET',
          path: url.pathname + url.search,
          headers: {
            ...Object.fromEntries(new Headers(init.headers).entries()),
            host: url.host,
          },
          ...tlsOptions,
          // Node bypasses the Agent when createConnection is supplied without an agent option.
          ...(tunnel && {
            createConnection: () =>
              secure
                ? connectTls({ socket: tunnel, host: hostname, ...tlsOptions })
                : tunnel,
          }),
          signal: requestSignal,
        },
        (response) => {
          if (
            (response.statusCode ?? 0) >= 300 &&
            (response.statusCode ?? 0) < 400
          ) {
            reject(
              new Error('Audit redirects are disabled to protect credentials')
            );
            request.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          response.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > maxResponseBytes) {
              reject(new Error('Audit response byte budget exceeded'));
              request.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on('error', reject);
          response.on('aborted', () =>
            reject(new Error('Upstream response was aborted'))
          );
          response.on('end', () => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(response.headers))
              if (value !== undefined)
                headers.set(
                  name,
                  Array.isArray(value) ? value.join(', ') : value
                );
            const status = response.statusCode ?? 502;
            const body = Buffer.concat(chunks);
            recordTokens(
              body.toString('utf8'),
              headers.get('content-type') ?? '',
              status
            );
            resolve(
              new Response(
                [204, 205, 304].includes(status) ? null : new Uint8Array(body),
                { status, headers }
              )
            );
          });
        }
      );
      if (tunnel && !secure) request.once('socket', () => tunnel.resume());
      request.on('error', reject);
      request.end(body || undefined);
    })
      .catch((error: unknown) => {
        requestSignal.throwIfAborted();
        throw error;
      })
      .finally(() => tunnel?.destroy());
  };
  return {
    usage,
    tokenUsage: () => tokens.snapshot(),
    signal,
    reserveRequest,
    close: () => clearTimeout(deadline),
    fetch:
      maxRequestDuration === undefined
        ? fetch
        : (input: string | URL, init: RequestInit = {}) => {
            const requestController = new AbortController();
            const timeout = setTimeout(() => {
              requestController.abort(new Error('Audit request timed out'));
            }, maxRequestDuration).unref();
            const requestSignal = init.signal
              ? AbortSignal.any([init.signal, requestController.signal])
              : requestController.signal;
            return fetch(input, { ...init, signal: requestSignal }).finally(
              () => clearTimeout(timeout)
            );
          },
  };
}
