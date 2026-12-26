import {
  type AgentOptions,
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
} from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { pipeline, Readable } from 'node:stream';
import { isLoopbackHostname } from '../contracts/endpoint.js';

// Ignore the global proxy. Do not reuse an idle socket across discovery and a
// possibly billable POST: a local server can retire it while the user is idle.
const loopbackOptions: AgentOptions = {
  keepAlive: false,
  lookup(_hostname, { all, family }, callback) {
    // Literal addresses skip lookup. Resolve localhost only to loopback addresses.
    if (all)
      callback(null, [
        { address: '::1', family: 6 },
        { address: '127.0.0.1', family: 4 },
      ]);
    else if (family === 6 || family === 'IPv6') callback(null, '::1', 6);
    else callback(null, '127.0.0.1', 4);
  },
};
const loopbackHttp = new HttpAgent(loopbackOptions);
const loopbackHttps = new HttpsAgent(loopbackOptions);

/** Send model requests without forwarding credentials or images to redirect targets. */
export const fetchModelEndpoint: typeof fetch = async (input, init) => {
  const url = input instanceof URL ? input : new URL(input instanceof Request ? input.url : input);
  if (
    !isLoopbackHostname(url.hostname) ||
    (url.protocol !== 'http:' && url.protocol !== 'https:')
  ) {
    return fetch(input, { ...init, redirect: 'manual' });
  }

  const body = init?.body;
  // JSON calls pass their existing string through unchanged; other BodyInit
  // values use native Request encoding and stream into the socket.
  const request =
    input instanceof Request || (body != null && typeof body !== 'string')
      ? new Request(input, init)
      : undefined;
  const method = request?.method ?? init?.method ?? 'GET';
  const signal = request?.signal ?? init?.signal ?? undefined;
  signal?.throwIfAborted();
  const supplied = request?.headers ?? init?.headers;
  const headers = Object.fromEntries(
    supplied instanceof Headers ? supplied : new Headers(supplied),
  );
  headers['accept-encoding'] = 'identity';

  const secure = url.protocol === 'https:';
  const send = secure ? httpsRequest : httpRequest;
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage>();
  const outbound = send(
    url,
    { agent: secure ? loopbackHttps : loopbackHttp, method, headers, signal },
    resolve,
  );
  outbound.once('error', reject);
  const requestBody = request?.body;
  if (requestBody == null) outbound.end(typeof body === 'string' ? body : undefined);
  else {
    pipeline(
      Readable.fromWeb(requestBody as Parameters<typeof Readable.fromWeb>[0]),
      outbound,
      (error) => {
        if (error != null) reject(error);
      },
    );
  }
  const response = await promise;
  const status = response.statusCode as number;
  if (status < 200 || status > 599) {
    response.destroy();
    throw new TypeError('Invalid model HTTP response status');
  }
  const responseHeaders = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) responseHeaders.append(name, item);
    } else if (value !== undefined) responseHeaders.append(name, value);
  }
  const options = { status, statusText: response.statusMessage ?? '', headers: responseHeaders };
  if (method === 'HEAD' || status === 204 || status === 205 || status === 304) {
    response.resume();
    return new Response(null, options);
  }
  const stream = Readable.toWeb(response, {
    strategy: {
      highWaterMark: response.readableHighWaterMark,
      size: (chunk: Uint8Array) => chunk.byteLength,
    },
  });
  return new Response(stream as ReadableStream<Uint8Array>, options);
};
