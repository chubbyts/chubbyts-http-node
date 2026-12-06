/* oxlint-disable functional/immutable-data */

import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { ClientHttp2Session } from 'node:http2';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import type { TLSSocket } from 'node:tls';
import { PassThrough, Readable, Writable } from 'node:stream';
import { buffer, text } from 'node:stream/consumers';
import { describe, expect, test, vi } from 'vitest';
import { useFunctionMock } from '@chubbyts/chubbyts-function-mock/dist/function-mock';
import type { ObjectMocks } from '@chubbyts/chubbyts-function-mock/dist/object-mock';
import { useObjectMock } from '@chubbyts/chubbyts-function-mock/dist/object-mock';
import type { Body, Headers, Response, Uri } from '@chubbyts/chubbyts-http-types/message';
import type { ServerRequestFactory, UriFactory } from '@chubbyts/chubbyts-http-types/message-factory';
import type { RequestHelpers } from '@chubbyts/chubbyts-http-types/message-helper';
import { createServerRequestFactory, createUriFactory } from '@chubbyts/chubbyts-http/message-factory';
import { createServerRequestHelpers } from '@chubbyts/chubbyts-http/message-helper';
import {
  createNodeRequestToServerRequestFactory,
  createResponseToNodeResponseEmitter,
  getUrl,
} from '../../src/node.js';

type Listener = (...args: Array<unknown>) => void;

const createSocket = (socket: { localAddress?: string; localPort?: number; encrypted?: boolean }) =>
  socket as TLSSocket;

const createResponse = (overrides: Partial<Response> = {}): Response => ({
  status: 200,
  reasonPhrase: 'OK',
  protocolVersion: '1.1',
  headers: {},
  body: Readable.from([], { objectMode: false }),
  ...overrides,
});

// writeHead is overloaded, its parameters cannot be inferred for the mock
const createWriteHead = (
  expectedStatusCode: number,
  expectedReasonPhrase: string,
  expectedHeaders: OutgoingHttpHeaders,
  error: Error | undefined = undefined,
) =>
  ((statusCode: number, reasonPhrase: string, headers: OutgoingHttpHeaders): ServerResponse => {
    expect(statusCode).toBe(expectedStatusCode);
    expect(reasonPhrase).toBe(expectedReasonPhrase);
    expect(headers).toEqual(expectedHeaders);

    if (error) {
      throw error;
    }

    // the emitter does not use the returned response
    return undefined as unknown as ServerResponse;
  }) as ServerResponse['writeHead'];

// a writable as response: like a ServerResponse, it does not get destroyed once finished, but gets closed. A slow one
// signals backpressure on every write (a high water mark of 1 byte, written on the next turn of the event loop)
type SocketWithWriteGeneric = { _writeGeneric: (...args: Array<unknown>) => unknown };

const createStreamNodeResponse = (writeHead: ServerResponse['writeHead'], slow = false) => {
  const chunks: Array<Buffer> = [];

  const nodeResponse = new Writable({
    autoDestroy: false,
    ...(slow ? { highWaterMark: 1 } : {}),
    write: (chunk: Buffer, _encoding, callback) => {
      chunks.push(chunk);

      if (slow) {
        setImmediate(callback);
      } else {
        callback();
      }
    },
  });

  nodeResponse.once('finish', () => nodeResponse.emit('close'));

  const closed = new Promise<void>((resolve) => nodeResponse.once('close', () => resolve()));

  return { nodeResponse: Object.assign(nodeResponse, { writeHead }) as unknown as ServerResponse, chunks, closed };
};

// the headers given to writeHead (node frames the body by them, see headersToNodeHeaders), as a plain object
const nodeHeadersOf = async (headers: Headers): Promise<OutgoingHttpHeaders> => {
  const writeHead = vi.fn((_statusCode: number, _reasonPhrase: string, _headers: OutgoingHttpHeaders) => undefined);

  const { nodeResponse, closed } = createStreamNodeResponse(writeHead as unknown as ServerResponse['writeHead']);

  createResponseToNodeResponseEmitter()(createResponse({ headers }), nodeResponse);

  await closed;

  return { ...writeHead.mock.calls[0][2] };
};

// the framing header lines of a raw http/1.1 response, as sent
const framingOf = (raw: string) =>
  raw
    .split('\r\n\r\n')[0]
    .split('\r\n')
    .filter((line) => /^(content-length|transfer-encoding):/i.test(line));

const uri: Uri = {
  scheme: 'https',
  userInfo: '',
  host: 'example.com',
  port: undefined,
  path: '/path/to/route',
  query: '',
  fragment: '',
};

// the implementation (factories and helpers) gets injected: mocked by a minimal one, which verifies the calls
const useImplementationMocks = (
  expected:
    | {
        url: string;
        method: string;
        protocolVersion: string;
        headers?: Array<[string, Array<string>]>;
        // without the optional withHeaders: falls back to withHeader for each header
        withoutWithHeaders?: boolean;
        withBody?: boolean;
      }
    | undefined = undefined,
) => {
  const [uriFactory, uriFactoryMocks] = useFunctionMock<UriFactory>(
    expected ? [{ parameters: [expected.url], return: uri }] : [],
  );

  const [serverRequestFactory, serverRequestFactoryMocks] = useFunctionMock<ServerRequestFactory>(
    expected
      ? [
          {
            parameters: [expected.method, uri],
            return: {
              method: expected.method,
              uri,
              protocolVersion: '1.1',
              headers: {},
              body: Readable.from([]),
              signal: new AbortController().signal,
              attributes: {},
            },
          },
        ]
      : [],
  );

  const [requestHelpers, requestHelpersMocks] = useObjectMock<RequestHelpers>(
    expected
      ? [
          {
            name: 'withProtocolVersion',
            callback: (message, protocolVersion) => {
              expect(protocolVersion).toBe(expected.protocolVersion);

              return { ...message, protocolVersion };
            },
          },
          { name: 'withSignal', callback: (request, signal) => ({ ...request, signal }) },
          ...(expected.withoutWithHeaders
            ? [
                { name: 'withHeaders', value: undefined } satisfies ObjectMocks<RequestHelpers>[number],
                ...(expected.headers ?? []).map(
                  ([expectedName, expectedValues]): ObjectMocks<RequestHelpers>[number] => ({
                    name: 'withHeader',
                    callback: (message, name, value) => {
                      expect(name).toBe(expectedName);
                      expect(value).toEqual(expectedValues);

                      return { ...message, headers: { ...message.headers, [name]: value as ReadonlyArray<string> } };
                    },
                  }),
                ),
              ]
            : [
                {
                  name: 'withHeaders',
                  // called as a method of the helpers, with all headers at once (own properties of a plain object)
                  value: function (this: unknown, message, headers) {
                    expect(Object.is(this, requestHelpers)).toBe(true);
                    expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
                    expect(Object.entries(headers)).toEqual(expected.headers ?? []);
                    expect(
                      Object.values(Object.getOwnPropertyDescriptors(headers)).map(
                        ({ enumerable, writable, configurable }) => ({ enumerable, writable, configurable }),
                      ),
                    ).toEqual(
                      (expected.headers ?? []).map(() => ({ enumerable: true, writable: true, configurable: true })),
                    );

                    return {
                      ...message,
                      headers: Object.fromEntries([...Object.entries(message.headers), ...Object.entries(headers)]),
                    } as typeof message;
                  },
                } satisfies ObjectMocks<RequestHelpers>[number],
              ]),
          ...(expected.withBody
            ? [
                {
                  name: 'withBody',
                  callback: (message, body) => ({ ...message, body }),
                } satisfies ObjectMocks<RequestHelpers>[number],
              ]
            : []),
        ]
      : [],
  );

  return {
    uriFactory,
    serverRequestFactory,
    requestHelpers,
    mocks: [uriFactoryMocks, serverRequestFactoryMocks, requestHelpersMocks],
  };
};

const expectAllMocksCalled = (mocks: ReadonlyArray<ReadonlyArray<unknown>>) => {
  mocks.forEach((mock) => expect(mock).toHaveLength(0));
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// the resolved url, or 'failed': resolving a url without throwing, to compare the outcomes of many of them at once
const resolveOrFailed = (resolver: () => string): string => {
  try {
    return resolver();
  } catch {
    return 'failed';
  }
};

// a real stream as request: the limited body gets piped from it
const createStreamNodeRequest = (body: Readable, rawHeaders: Array<string> = []): IncomingMessage =>
  Object.assign(body, {
    method: 'POST',
    rawHeaders,
    url: '/path/to/route',
    httpVersion: '1.1',
  }) as unknown as IncomingMessage;

// a stream request with a request body max bytes (of 4 by default), the implementation mocks verify the calls
const createLimitedServerRequest = (
  nodeRequest: IncomingMessage,
  requestBodyMaxBytes = 4,
  headers: Array<[string, Array<string>]> = [],
  protocolVersion = '1.1',
) => {
  const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
    { name: 'closed', value: false },
    { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
  ]);

  const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
    url: 'https://example.com/path/to/route',
    method: 'POST',
    protocolVersion,
    headers,
    withBody: true,
  });

  const serverRequest = createNodeRequestToServerRequestFactory(
    uriFactory,
    serverRequestFactory,
    requestHelpers,
    'https://example.com',
    undefined,
    requestBodyMaxBytes,
  )(nodeRequest, nodeResponse);

  return { serverRequest, mocks: [nodeResponseMocks, ...mocks] };
};

const getUrlWithBaseUrl = (baseUrl: string) => {
  const [nodeRequest] = useObjectMock<IncomingMessage>([{ name: 'url', value: '/a' }]);

  return getUrl(nodeRequest, baseUrl);
};

describe('node', () => {
  describe('getUrl', () => {
    test('with base url', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([{ name: 'url', value: undefined }]);

      expect(getUrl(nodeRequest, 'https://example.com')).toMatchInlineSnapshot('"https://example.com/"');

      expect(nodeRequestMocks).toHaveLength(0);
    });

    test.each([
      ['https://example.com/', 'https://example.com/path/to/route'],
      ['https://example.com/app', 'https://example.com/app/path/to/route'],
      ['https://example.com/app/', 'https://example.com/app/path/to/route'],
    ])('with base url "%s"', (baseUrl, expected) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'url', value: '/path/to/route' },
      ]);

      expect(getUrl(nodeRequest, baseUrl)).toBe(expected);

      expect(nodeRequestMocks).toHaveLength(0);
    });

    test.each([
      [{ localAddress: '192.168.1.5', localPort: 8443, encrypted: true }, 'https://192.168.1.5:8443/path/to/route'],
      [{ localAddress: '127.0.0.1', localPort: 443, encrypted: true }, 'https://127.0.0.1/path/to/route'],
      [{ encrypted: true }, 'https://127.0.0.1/path/to/route'],
      [{ localAddress: '192.168.1.5', localPort: 8080 }, 'http://192.168.1.5:8080/path/to/route'],
      [{ localAddress: '192.168.1.5', localPort: 8080, encrypted: false }, 'http://192.168.1.5:8080/path/to/route'],
      [{ localAddress: '127.0.0.1', localPort: 80 }, 'http://127.0.0.1/path/to/route'],
      [{}, 'http://127.0.0.1/path/to/route'],
      [{ localAddress: '::1', localPort: 8080 }, 'http://[::1]:8080/path/to/route'],
      [{ localAddress: 'fe80::1%eth0', localPort: 8080 }, 'http://[fe80::1]:8080/path/to/route'],
    ])('without base url, with socket %j', (socket, expected) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'url', value: '/path/to/route' },
        { name: 'socket', value: createSocket(socket) },
      ]);

      expect(getUrl(nodeRequest)).toBe(expected);

      expect(nodeRequestMocks).toHaveLength(0);
    });

    test('with empty base url, like without base url', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'url', value: '/path/to/route' },
        { name: 'socket', value: createSocket({ localAddress: '192.168.1.5', localPort: 8080 }) },
      ]);

      expect(getUrl(nodeRequest, '')).toBe('http://192.168.1.5:8080/path/to/route');

      expect(nodeRequestMocks).toHaveLength(0);
    });

    test.each([
      [
        '//evil.com/path/to/route',
        'Request target "//evil.com/path/to/route" resolves to origin "https://evil.com" instead of the expected origin "https://example.com"',
      ],
      [
        '/\\evil.com/path/to/route',
        'Request target "/\\evil.com/path/to/route" resolves to origin "https://evil.com" instead of the expected origin "https://example.com"',
      ],
      // tab, line feed and carriage return get removed by the url parser: the third character becomes the second
      ...['\t', '\n', '\r'].flatMap((removed) =>
        ['/', '\\'].map((separator): [string, string] => [
          `/${removed}${separator}evil.com/path/to/route`,
          `Request target "/${removed}${separator}evil.com/path/to/route" resolves to origin "https://evil.com" instead of the expected origin "https://example.com"`,
        ]),
      ),
      [
        'http://evil.com/path/to/route',
        'Unsupported request target "http://evil.com/path/to/route": only origin-form (starting with "/") is supported',
      ],
      ['evil.com:443', 'Unsupported request target "evil.com:443": only origin-form (starting with "/") is supported'],
      ['*', 'Unsupported request target "*": only origin-form (starting with "/") is supported'],
    ])('with base url, with request target "%s"', (url, expected) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([{ name: 'url', value: url }]);

      expect(() => getUrl(nodeRequest, 'https://example.com')).toThrow(expected);

      expect(nodeRequestMocks).toHaveLength(0);
    });
  });

  describe('getUrl, resolved like a relative reference against the origin of the base url', () => {
    test.each([
      ['https://example.com', '/', 'https://example.com/'],
      ['https://example.com', '/?key=value#fragment', 'https://example.com/?key=value#fragment'],
      ['https://example.com', '/a/./b/../c/%2e%2e/d e', 'https://example.com/a/d%20e'],
      ['https://example.com', '/a\\b\tc', 'https://example.com/a/bc'],
      ['https://example.com:443/app/', '/a//b', 'https://example.com/app/a//b'],
      ['http://example.com:8080/app', '/../../a', 'http://example.com:8080/a'],
      ['https://user:password@example.com/app', '/a', 'https://example.com/app/a'],
      // the path of a blob url is its inner url, which does not start with a '/'
      ['blob:https://example.com/uuid', '/a', 'https://example.com/uuid/a'],
    ])('with base url "%s", with request target "%s"', (baseUrl, url, expected) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([{ name: 'url', value: url }]);

      expect(getUrl(nodeRequest, baseUrl)).toBe(expected);

      expect(nodeRequestMocks).toHaveLength(0);
    });

    test.each([
      [
        'https://example.com',
        '//user@example.com/a',
        'Request target "//user@example.com/a" must not contain userinfo',
      ],
      [
        'https://example.com',
        '//:pass@example.com/a',
        'Request target "//:pass@example.com/a" must not contain userinfo',
      ],
      ['https://example.com//evil.com', '/a', 'resolves to origin "https://evil.com"'],
      ['file:///some/path', '/a', 'Invalid URL'],
      ['foo://example.com/app', '/a', 'Invalid URL'],
      ['not-a-url', '/a', 'Invalid URL'],
    ])('with base url "%s", with request target "%s", fails', (baseUrl, url, expected) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([{ name: 'url', value: url }]);

      expect(() => getUrl(nodeRequest, baseUrl)).toThrow(expected);

      expect(nodeRequestMocks).toHaveLength(0);
    });

    test('with base url with an opaque origin, fails like resolving against it', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([{ name: 'url', value: '/a' }]);

      try {
        getUrl(nodeRequest, 'file:///some/path');

        throw new Error('Expected an invalid url');
      } catch (error) {
        expect(error).toMatchObject({ code: 'ERR_INVALID_URL', input: '/some/path/a', base: 'null' });
      }

      expect(nodeRequestMocks).toHaveLength(0);
    });

    // the request targets the url parser keeps as they are get appended to the origin without parsing them: every
    // combination of up to three of these parts has to result in the same url (or failure) as resolving it
    test('with request targets combined of characters handled differently by the url parser', () => {
      const parts = [
        'a',
        '_',
        '~',
        '-',
        '.',
        '..',
        '!',
        "'",
        '(',
        ':',
        '@',
        '/',
        '\\',
        '%',
        '%2e',
        '%2E',
        '%41',
        '?',
        '#',
      ];
      const otherParts = ['=', '&', '+', ' ', '"', '<', '`', '{', '|', '^', '[', '\t', 'é'];
      const baseUrls = [
        'https://example.com',
        'http://[::1]:8080/app/',
        'https://example.com//evil.com',
        'blob:https://example.com/uuid',
        'file:///some/path',
      ];

      const combinations = [...parts, ...otherParts].flatMap((first) =>
        [...parts, ''].flatMap((second) => [...parts, ''].map((third) => `/${first}${second}${third}`)),
      );

      const mismatches = baseUrls.flatMap((baseUrl) => {
        const { origin, pathname } = new URL(baseUrl);
        const pathPrefix = pathname.replace(/\/$/, '');

        return combinations.flatMap((url) => {
          const expected = resolveOrFailed(() => {
            const resolved = new URL(pathPrefix + url, origin);

            return resolved.origin === origin && resolved.username === '' && resolved.password === ''
              ? resolved.href
              : 'failed';
          });

          // a plain object instead of a mock: tens of thousands of requests
          const actual = resolveOrFailed(() => getUrl({ url } as IncomingMessage, baseUrl));

          return actual === expected ? [] : [{ baseUrl, url, expected, actual }];
        });
      });

      expect(combinations.length).toBeGreaterThan(10_000);
      expect(mismatches).toEqual([]);
    });

    test.each(['/', '/path/to/route', '/path/to/route?key=value&other=value', '/path/to/route?'])(
      'with request target "%s", without resolving it',
      (url) => {
        // the base url gets parsed once (and cached)
        getUrl({ url: '/' } as IncomingMessage, 'https://example.com/app');

        const urlSpy = vi.spyOn(globalThis, 'URL');

        expect(getUrl({ url } as IncomingMessage, 'https://example.com/app')).toBe(`https://example.com/app${url}`);
        expect(urlSpy).not.toHaveBeenCalled();

        urlSpy.mockRestore();
      },
    );

    test('with changing base urls', () => {
      expect(getUrlWithBaseUrl('https://example.com/one')).toBe('https://example.com/one/a');
      expect(getUrlWithBaseUrl('https://example.org/two/')).toBe('https://example.org/two/a');
      expect(getUrlWithBaseUrl('https://example.org/two/')).toBe('https://example.org/two/a');
      expect(getUrlWithBaseUrl('https://example.com/one')).toBe('https://example.com/one/a');

      // a failing base url must not replace (parts of) the last one
      expect(() => getUrlWithBaseUrl('not-a-url')).toThrow('Invalid URL');
      expect(getUrlWithBaseUrl('https://example.com/one')).toBe('https://example.com/one/a');

      // more than the bounded cache size (8) evicts old entries cleanly without failing
      Array.from({ length: 10 }, (_, i) => i).forEach((i) => {
        expect(getUrlWithBaseUrl(`https://example-${i}.com/app`)).toBe(`https://example-${i}.com/app/a`);
      });
    });

    test('with more base urls than get cached', async () => {
      // the cache is module state: a fresh module starts with an empty one
      vi.resetModules();
      const { getUrl: freshGetUrl } = await import('../../src/node.js');

      // every parsing of a base url (the paths get appended without parsing them)
      const parsed: Array<string> = [];

      vi.stubGlobal(
        'URL',
        class extends URL {
          constructor(input: string | URL, base?: string | URL) {
            super(input, base);
            parsed.push(String(input));
          }
        },
      );

      try {
        const resolve = (i: number) =>
          expect(freshGetUrl({ url: '/a' } as IncomingMessage, `https://example${i}.com`)).toBe(
            `https://example${i}.com/a`,
          );

        // eight base urls get cached: each one parsed once
        [1, 2, 3, 4, 5, 6, 7, 8].forEach(resolve);
        resolve(1);

        // a ninth one clears the full cache: the evicted ones get parsed again, the ninth one is cached
        resolve(9);
        resolve(2);
        resolve(9);

        expect(parsed).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 2].map((i) => `https://example${i}.com`));
      } finally {
        vi.unstubAllGlobals();
      }
    });

    test.each([null, undefined])('without base url, with detached %s socket', (socket) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'url', value: '/path/to/route' },
        { name: 'socket', value: socket as unknown as TLSSocket },
      ]);

      expect(getUrl(nodeRequest)).toBe('http://127.0.0.1/path/to/route');

      expect(nodeRequestMocks).toHaveLength(0);
    });
  });

  describe('createNodeRequestToServerRequestFactory', () => {
    test('without method', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([{ name: 'method', value: undefined }]);
      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks();

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
      );

      expect(() => nodeRequestToServerRequestFactory(nodeRequest, nodeResponse)).toThrow('Request method is missing');

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with method, without base url', async () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'GET' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: '/path/to/route?key=value' },
        { name: 'socket', value: createSocket({ localAddress: '192.168.1.5', localPort: 443, encrypted: true }) },
        { name: 'httpVersion', value: '1.1' },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        {
          name: 'on',
          callback: ((event: string) => {
            expect(event).toBe('close');

            return nodeResponse;
          }) as ServerResponse['on'],
        },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://192.168.1.5/path/to/route?key=value',
        method: 'GET',
        protocolVersion: '1.1',
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
      );

      const serverRequest = nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      expect(serverRequest.method).toBe('GET');
      expect(serverRequest.uri).toBe(uri);
      expect(serverRequest.protocolVersion).toBe('1.1');
      expect(serverRequest.headers).toEqual({});
      expect(serverRequest.attributes).toEqual({});
      expect(serverRequest.signal.aborted).toBe(false);

      // the body of a GET request gets ignored: the (empty) body of the factory is kept
      expect(await text(serverRequest.body)).toBe('');

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with method, with base url', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'HEAD' },
        {
          name: 'rawHeaders',
          value: [
            'Content-Type',
            'text/plain',
            'x-custom',
            'value1',
            'X-Custom',
            'value2',
            'Cookie',
            'sessionId=abc123',
            'Cookie',
            'ui_lang=en-US',
            'Authorization',
            'Bearer token1',
          ],
        },
        { name: 'url', value: '/path/to/route' },
        { name: 'httpVersion', value: '1.0' },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      // grouped by the lowercased name, in the order of the first occurrence
      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'HEAD',
        protocolVersion: '1.0',
        headers: [
          ['content-type', ['text/plain']],
          ['x-custom', ['value1', 'value2']],
          ['cookie', ['sessionId=abc123', 'ui_lang=en-US']],
          ['authorization', ['Bearer token1']],
        ],
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      );

      const serverRequest = nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      expect(serverRequest.method).toBe('HEAD');
      expect(serverRequest.protocolVersion).toBe('1.0');
      expect(serverRequest.headers).toMatchInlineSnapshot(`
        {
          "authorization": [
            "Bearer token1",
          ],
          "content-type": [
            "text/plain",
          ],
          "cookie": [
            "sessionId=abc123",
            "ui_lang=en-US",
          ],
          "x-custom": [
            "value1",
            "value2",
          ],
        }
      `);

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with method, with base url, without withHeaders', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'HEAD' },
        {
          name: 'rawHeaders',
          value: [
            'Content-Type',
            'text/plain',
            'x-custom',
            'value1',
            'X-Custom',
            'value2',
            'Cookie',
            'sessionId=abc123',
            'Cookie',
            'ui_lang=en-US',
            'Authorization',
            'Bearer token1',
          ],
        },
        { name: 'url', value: '/path/to/route' },
        { name: 'httpVersion', value: '1.0' },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      // grouped by the lowercased name, in the order of the first occurrence
      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'HEAD',
        protocolVersion: '1.0',
        withoutWithHeaders: true,
        headers: [
          ['content-type', ['text/plain']],
          ['x-custom', ['value1', 'value2']],
          ['cookie', ['sessionId=abc123', 'ui_lang=en-US']],
          ['authorization', ['Bearer token1']],
        ],
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      );

      const serverRequest = nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      expect(serverRequest.method).toBe('HEAD');
      expect(serverRequest.protocolVersion).toBe('1.0');
      expect(serverRequest.headers).toMatchInlineSnapshot(`
        {
          "authorization": [
            "Bearer token1",
          ],
          "content-type": [
            "text/plain",
          ],
          "cookie": [
            "sessionId=abc123",
            "ui_lang=en-US",
          ],
          "x-custom": [
            "value1",
            "value2",
          ],
        }
      `);

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test.each([false, true])(
      'with headers named like object prototype properties, without withHeaders: %s',
      (withoutWithHeaders) => {
        const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
          { name: 'method', value: 'GET' },
          {
            name: 'rawHeaders',
            value: ['__proto__', 'value1', 'Constructor', 'value2', '__Proto__', 'value3', 'constructor', 'value4'],
          },
          { name: 'url', value: '/' },
          { name: 'httpVersion', value: '1.1' },
        ]);

        const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
          { name: 'closed', value: false },
          { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
        ]);

        // own properties: neither the prototype gets changed, nor a property of it taken for a header
        const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
          url: 'https://example.com/',
          method: 'GET',
          protocolVersion: '1.1',
          withoutWithHeaders,
          headers: [
            ['__proto__', ['value1', 'value3']],
            ['constructor', ['value2', 'value4']],
          ],
        });

        const serverRequest = createNodeRequestToServerRequestFactory(
          uriFactory,
          serverRequestFactory,
          requestHelpers,
          'https://example.com',
        )(nodeRequest, nodeResponse);

        expect(Object.getPrototypeOf(serverRequest.headers)).toBe(Object.prototype);
        expect(Object.entries(serverRequest.headers)).toEqual([
          ['__proto__', ['value1', 'value3']],
          ['constructor', ['value2', 'value4']],
        ]);

        expect(nodeRequestMocks).toHaveLength(0);
        expect(nodeResponseMocks).toHaveLength(0);
        expectAllMocksCalled(mocks);
      },
    );

    test('with http/2', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'GET' },
        {
          name: 'rawHeaders',
          value: [':method', 'GET', ':path', '/', ':authority', 'evil.com', ':scheme', 'http', 'x-custom', 'value1'],
        },
        { name: 'url', value: '/' },
        { name: 'httpVersion', value: '2.0' },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      // the pseudo-headers are skipped
      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/',
        method: 'GET',
        protocolVersion: '2',
        headers: [['x-custom', ['value1']]],
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      );

      const serverRequest = nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      expect(serverRequest.protocolVersion).toBe('2');
      expect(serverRequest.headers).toEqual({ 'x-custom': ['value1'] });

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test.each(['authorization', 'proxy-authorization'])('with multiple %s headers', (name) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'GET' },
        { name: 'rawHeaders', value: [name, 'Basic dXNlcjE=', name.toUpperCase(), 'Basic dXNlcjI='] },
      ]);
      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks();

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      );

      expect(() => nodeRequestToServerRequestFactory(nodeRequest, nodeResponse)).toThrow(
        `Request contains multiple "${name}" headers`,
      );

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with absolute-form request target', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'GET' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: 'http://evil.com/path/to/route' },
      ]);
      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks();

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      );

      expect(() => nodeRequestToServerRequestFactory(nodeRequest, nodeResponse)).toThrow(
        'Unsupported request target "http://evil.com/path/to/route": only origin-form (starting with "/") is supported',
      );

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test.each([
      [false, true],
      [true, false],
    ])('with response closed, with writableFinished %s', (writableFinished, aborted) => {
      const closeListeners: Array<Listener> = [];

      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'GET' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: '/' },
        { name: 'httpVersion', value: '1.1' },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        {
          name: 'on',
          callback: ((event: string, listener: Listener) => {
            expect(event).toBe('close');

            closeListeners.push(listener);

            return nodeResponse;
          }) as ServerResponse['on'],
        },
        { name: 'writableFinished', value: writableFinished },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/',
        method: 'GET',
        protocolVersion: '1.1',
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      );

      const serverRequest = nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      expect(serverRequest.signal.aborted).toBe(false);

      closeListeners.forEach((listener) => listener());

      expect(serverRequest.signal.aborted).toBe(aborted);

      if (aborted) {
        expect((serverRequest.signal.reason as Error).name).toBe('AbortError');
      }

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with body, without request body timeout', async () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'POST' },
        { name: 'rawHeaders', value: ['content-type', 'application/json'] },
        { name: 'url', value: '/path/to/route' },
        { name: 'httpVersion', value: '1.1' },
        {
          name: 'on',
          callback: ((event: string, listener: Listener) => {
            expect(event).toBe('error');

            // the guard swallows the error instead of letting it surface as an unhandled 'error' event
            expect(listener(new Error('client aborted'))).toBeUndefined();

            return nodeRequest;
          }) as IncomingMessage['on'],
        },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        headers: [['content-type', ['application/json']]],
        withBody: true,
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      );

      const serverRequest = nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      expect(serverRequest.method).toBe('POST');

      // an IncomingMessage already is a body
      expect(serverRequest.body).toBe(nodeRequest);

      // no request body timeout is configured: no timer may destroy the request afterwards (a destroy call would
      // fail with a missing mock)
      await wait(50);

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with body, with request body timeout, with stalling request', async () => {
      const destroyed = Promise.withResolvers<Error>();

      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'POST' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: '/path/to/route' },
        { name: 'httpVersion', value: '1.1' },
        { name: 'on', callback: (() => nodeRequest) as IncomingMessage['on'] },
        { name: 'closed', value: false },
        {
          name: 'on',
          callback: ((event: string) => {
            expect(event).toBe('close');

            return nodeRequest;
          }) as IncomingMessage['on'],
        },
        {
          name: 'destroy',
          callback: (error?: Error): IncomingMessage => {
            destroyed.resolve(error as Error);

            return nodeRequest;
          },
        },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        withBody: true,
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
        50,
      );

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      // the timeout must not keep the process alive
      expect((setTimeoutSpy.mock.results[0].value as NodeJS.Timeout).hasRef()).toBe(false);

      setTimeoutSpy.mockRestore();

      expect((await destroyed.promise).message).toBe('Request body has not been fully received within 50ms');

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with body, with request body timeout, with body received in time', async () => {
      const closeListeners: Array<Listener> = [];

      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'POST' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: '/path/to/route' },
        { name: 'httpVersion', value: '1.1' },
        { name: 'on', callback: (() => nodeRequest) as IncomingMessage['on'] },
        { name: 'closed', value: false },
        {
          name: 'on',
          callback: ((event: string, listener: Listener) => {
            expect(event).toBe('close');

            closeListeners.push(listener);

            return nodeRequest;
          }) as IncomingMessage['on'],
        },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        withBody: true,
      });

      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
        50,
      );

      nodeRequestToServerRequestFactory(nodeRequest, nodeResponse);

      // the body has been fully received: the timeout gets cleared and must not destroy the request (a destroy call
      // would fail with a missing mock)
      closeListeners.forEach((listener) => listener());

      await wait(100);

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });
    test.each([
      [['ab', 'cd'], []],
      [
        ['ab', 'cd'],
        ['content-length', '4'],
      ],
    ])(
      'with body, with request body max bytes, with body %j within the limit, with headers %j',
      async (chunks, rawHeaders) => {
        const nodeRequest = createStreamNodeRequest(
          Readable.from(chunks.map((chunk) => Buffer.from(chunk))),
          rawHeaders,
        );

        const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
          { name: 'closed', value: false },
          { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
        ]);

        const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
          url: 'https://example.com/path/to/route',
          method: 'POST',
          protocolVersion: '1.1',
          headers: rawHeaders.length > 0 ? [['content-length', ['4']]] : [],
          withBody: true,
        });

        const serverRequest = createNodeRequestToServerRequestFactory(
          uriFactory,
          serverRequestFactory,
          requestHelpers,
          'https://example.com',
          undefined,
          4,
        )(nodeRequest, nodeResponse);

        expect(serverRequest.body).not.toBe(nodeRequest);
        expect(await text(serverRequest.body)).toBe('abcd');

        expect(nodeResponseMocks).toHaveLength(0);
        expectAllMocksCalled(mocks);
      },
    );

    test('with body, with request body max bytes of 0, with empty body', async () => {
      const nodeRequest = createStreamNodeRequest(Readable.from([]));

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        withBody: true,
      });

      const serverRequest = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
        undefined,
        0,
      )(nodeRequest, nodeResponse);

      expect(await text(serverRequest.body)).toBe('');

      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with too large received body', async () => {
      const nodeRequest = createStreamNodeRequest(Readable.from([Buffer.from('abc'), Buffer.from('de')]));

      // records the state of the limited body when the request gets destroyed (first call only)
      const state: { body?: Readable; bodyDestroyedOnDestroy?: boolean; bodyDestroyedOnNextTick?: boolean } = {};
      const destroy = nodeRequest.destroy.bind(nodeRequest);

      nodeRequest.destroy = (error?: Error) => {
        if (state.bodyDestroyedOnDestroy === undefined) {
          state.bodyDestroyedOnDestroy = state.body?.destroyed;

          // scheduled before the events of the destroyed request: runs before the listeners react to them
          process.nextTick(() => {
            state.bodyDestroyedOnNextTick = state.body?.destroyed;
          });
        }

        return destroy(error);
      };

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        withBody: true,
      });

      const serverRequest = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
        undefined,
        4,
      )(nodeRequest, nodeResponse);

      state.body = serverRequest.body as Readable;

      await expect(text(serverRequest.body)).rejects.toThrow('Request body exceeds the maximum of 4 bytes');

      // the request (and therefore the connection) got destroyed right away, before the body errored (not only by
      // the listeners afterwards): the handler cannot respond while the client is still sending, the body errored
      // right away as well (not only by the listeners reacting to the destroyed request)
      expect(nodeRequest.destroyed).toBe(true);
      expect(state).toEqual({ body: serverRequest.body, bodyDestroyedOnDestroy: false, bodyDestroyedOnNextTick: true });

      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with too large content-length', async () => {
      const chunks = { read: 0 };

      const nodeRequest = createStreamNodeRequest(
        new Readable({
          read() {
            chunks.read++;
            this.push(null);
          },
        }),
        ['content-length', '5'],
      );

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        headers: [['content-length', ['5']]],
        withBody: true,
      });

      const serverRequest = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
        undefined,
        4,
      )(nodeRequest, nodeResponse);

      // rejected before reading the body, the body is the limited body as well (same type as within the limit)
      expect(nodeRequest.destroyed).toBe(true);
      expect(serverRequest.body).not.toBe(nodeRequest);
      expect((serverRequest.body as Readable).destroyed).toBe(true);

      await wait(0);

      // the error of the not (yet) iterated body must not surface as an unhandled 'error' event
      expect((serverRequest.body as Readable).errored).toMatchObject({
        message: 'Request body exceeds the maximum of 4 bytes',
      });

      await expect(text(serverRequest.body)).rejects.toThrow('Request body exceeds the maximum of 4 bytes');

      expect(chunks.read).toBe(0);

      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test.each([NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
      'with invalid request body max bytes %s',
      (requestBodyMaxBytes) => {
        const [uriFactory, uriFactoryMocks] = useFunctionMock<UriFactory>([]);
        const [serverRequestFactory, serverRequestFactoryMocks] = useFunctionMock<ServerRequestFactory>([]);
        const [requestHelpers, requestHelpersMocks] = useObjectMock<RequestHelpers>([]);

        expect(() =>
          createNodeRequestToServerRequestFactory(
            uriFactory,
            serverRequestFactory,
            requestHelpers,
            'https://example.com',
            undefined,
            requestBodyMaxBytes,
          ),
        ).toThrow(`Request body max bytes "${requestBodyMaxBytes}" must be a non-negative safe integer`);

        expect(uriFactoryMocks).toHaveLength(0);
        expect(serverRequestFactoryMocks).toHaveLength(0);
        expect(requestHelpersMocks).toHaveLength(0);
      },
    );

    test.each([NaN, Infinity, -1, 0, 1.5, 2 ** 31])(
      'with invalid request body timeout ms %s',
      (requestBodyTimeoutMs) => {
        const [uriFactory, uriFactoryMocks] = useFunctionMock<UriFactory>([]);
        const [serverRequestFactory, serverRequestFactoryMocks] = useFunctionMock<ServerRequestFactory>([]);
        const [requestHelpers, requestHelpersMocks] = useObjectMock<RequestHelpers>([]);

        expect(() =>
          createNodeRequestToServerRequestFactory(
            uriFactory,
            serverRequestFactory,
            requestHelpers,
            'https://example.com',
            requestBodyTimeoutMs,
          ),
        ).toThrow(`Request body timeout ms "${requestBodyTimeoutMs}" must be an integer between 1 and 2147483647`);

        expect(uriFactoryMocks).toHaveLength(0);
        expect(serverRequestFactoryMocks).toHaveLength(0);
        expect(requestHelpersMocks).toHaveLength(0);
      },
    );

    test.each([1, 2 ** 31 - 1])('with valid request body timeout ms %s', (requestBodyTimeoutMs) => {
      const [uriFactory] = useFunctionMock<UriFactory>([]);
      const [serverRequestFactory] = useFunctionMock<ServerRequestFactory>([]);
      const [requestHelpers] = useObjectMock<RequestHelpers>([]);

      expect(() =>
        createNodeRequestToServerRequestFactory(
          uriFactory,
          serverRequestFactory,
          requestHelpers,
          'https://example.com',
          requestBodyTimeoutMs,
        ),
      ).not.toThrow();
    });

    test('with body, with request body max bytes, with request body timeout, with stalling request', async () => {
      const nodeRequest = createStreamNodeRequest(new Readable({ read: () => {} }));

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        withBody: true,
      });

      const serverRequest = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
        10,
        4,
      )(nodeRequest, nodeResponse);

      // the destroyed request destroys the limited body
      await expect(text(serverRequest.body)).rejects.toThrow('Request body has not been fully received within 10ms');

      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });
    test('with body, with request body max bytes, without pipeline', async () => {
      const abortSpy = vi.spyOn(AbortController.prototype, 'abort');

      const nodeRequest = createStreamNodeRequest(Readable.from([Buffer.from('abcd')]));

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest);

      expect(await text(serverRequest.body)).toBe('abcd');

      await wait(0);

      // pipeline would abort its internal AbortController, even on success (a DOMException with a stack trace)
      expect(abortSpy).not.toHaveBeenCalled();

      abortSpy.mockRestore();

      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with request closed before it ended', async () => {
      const nodeRequest = createStreamNodeRequest(new Readable({ read: () => {} }));

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest);

      // destroyed without an error: still not a complete body
      nodeRequest.destroy();

      await expect(text(serverRequest.body)).rejects.toThrow('Request body has been closed before it ended');

      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with failing request, with body not iterated', async () => {
      const error = new Error('aborted');

      const nodeRequest = createStreamNodeRequest(new Readable({ read: () => {} }));

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest);

      nodeRequest.destroy(error);

      await wait(0);

      // the error of the not iterated body must not surface as an unhandled 'error' event
      expect((serverRequest.body as Readable).errored).toBe(error);

      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with body read after the request ended', async () => {
      const nodeRequest = createStreamNodeRequest(Readable.from([Buffer.from('ab'), Buffer.from('cd')]));

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest);

      // reading started (e.g. a peek), the request ended (and closed) before the handler reads the rest of the body
      (serverRequest.body as Readable).read(0);

      await new Promise((resolve) => nodeRequest.once('close', resolve));

      // the body is still complete
      expect(nodeRequest.readableEnded).toBe(true);
      expect(await text(serverRequest.body)).toBe('abcd');

      expectAllMocksCalled(mocks);
    });

    test.each([
      [[], []],
      [['content-length', '0'], [['content-length', ['0']]]],
    ] as Array<[Array<string>, Array<[string, Array<string>]>]>)(
      'with body, with request body max bytes, with body read after the request ended, without a declared body, with headers %j',
      async (rawHeaders, headers) => {
        const nodeRequest = createStreamNodeRequest(Readable.from([]), rawHeaders);
        nodeRequest.resume();
        await new Promise((resolve) => nodeRequest.once('end', resolve));

        const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest, 4, headers);

        // the request ended before the handler reads the body, nothing got discarded: the body is empty
        expect(nodeRequest.readableEnded).toBe(true);
        expect(await text(serverRequest.body)).toBe('');

        expectAllMocksCalled(mocks);
      },
    );

    test.each([
      [['content-length', '4'], [['content-length', ['4']]]],
      [['transfer-encoding', 'chunked'], [['transfer-encoding', ['chunked']]]],
    ] as Array<[Array<string>, Array<[string, Array<string>]>]>)(
      'with body, with request body max bytes, with body read after the request ended, with a declared body, with headers %j',
      async (rawHeaders, headers) => {
        // node dumps the body nobody reads once the response has been sent: the request ends without the body
        const nodeRequest = createStreamNodeRequest(Readable.from([Buffer.from('abcd')]), rawHeaders);
        nodeRequest.resume();
        await new Promise((resolve) => nodeRequest.once('close', resolve));

        const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest, 4, headers);

        // the data is gone: reading the body fails instead of silently resulting in an empty body
        await expect(text(serverRequest.body)).rejects.toThrow('Request body has been discarded before it got read');

        expectAllMocksCalled(mocks);
      },
    );

    test('with body, with request body max bytes, with body no longer read', async () => {
      const nodeRequest = createStreamNodeRequest(new Readable({ read: () => {} }));
      nodeRequest.push('ab');

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest);

      // oxlint-disable-next-line no-unreachable-loop
      for await (const chunk of serverRequest.body) {
        expect(Buffer.from(chunk).toString()).toBe('ab');

        break;
      }

      await wait(0);

      // the handler stopped reading the body: the request (and therefore the connection) gets destroyed
      expect(nodeRequest.destroyed).toBe(true);
      expect(nodeRequest.errored).toBeNull();

      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with request not destroyed on end', async () => {
      // a request which does not get destroyed once ended: the read body must not destroy it either
      const nodeRequest = createStreamNodeRequest(new Readable({ read: () => {}, autoDestroy: false }));
      nodeRequest.push('abcd');
      nodeRequest.push(null);

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest);

      expect(await text(serverRequest.body)).toBe('abcd');

      await wait(0);

      expect((serverRequest.body as Readable).destroyed).toBe(true);
      expect(nodeRequest.destroyed).toBe(false);

      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with body not read', async () => {
      const chunks = Array.from({ length: 16 }, (_, i) => Buffer.alloc(16 * 1024, i));

      const nodeRequest = createStreamNodeRequest(Readable.from(chunks));

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest, 1024 * 1024);

      await wait(10);

      const body = serverRequest.body as Readable;

      // lazy flowing: nothing is buffered until the handler actually reads the body
      expect(body.readableLength).toBe(0);

      // reading starts: the request flows into the limited body
      body.read(0);

      await wait(10);

      // backpressure: the full limited body paused the request, instead of buffering the whole request body
      expect(nodeRequest.isPaused()).toBe(true);
      expect(body.readableLength).toBeGreaterThan(0);
      expect(body.readableLength).toBeLessThan(16 * 16 * 1024);

      expect((await buffer(body)).equals(Buffer.concat(chunks))).toBe(true);

      expectAllMocksCalled(mocks);
    });

    test('with empty base url, like without base url', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'GET' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: '/path/to/route' },
        { name: 'socket', value: createSocket({ localAddress: '192.168.1.5', localPort: 8080 }) },
        { name: 'httpVersion', value: '1.1' },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'http://192.168.1.5:8080/path/to/route',
        method: 'GET',
        protocolVersion: '1.1',
      });

      createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        '',
      )(nodeRequest, nodeResponse);

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with http/2, read right away', async () => {
      const chunks = Array.from({ length: 16 }, (_, i) => Buffer.alloc(16 * 1024, i));

      const nodeRequest = Object.assign(createStreamNodeRequest(Readable.from(chunks)), { httpVersion: '2.0' });

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest, 1024 * 1024, [], '2');

      await wait(10);

      const body = serverRequest.body as Readable;

      // http/2 has no dump of an unread body: the request flows into the limited body before the handler reads it,
      // backpressure pauses it until the handler does
      expect(body.readableLength).toBeGreaterThan(0);
      expect(body.readableLength).toBeLessThan(16 * 16 * 1024);
      expect(nodeRequest.isPaused()).toBe(true);

      expect((await buffer(body)).equals(Buffer.concat(chunks))).toBe(true);

      expectAllMocksCalled(mocks);
    });

    test('with body, with request body max bytes, with http/2, with bodies not read by the handler', async () => {
      const nodeRequestToServerRequestFactory = createNodeRequestToServerRequestFactory(
        createUriFactory(),
        createServerRequestFactory(),
        createServerRequestHelpers(),
        'https://example.com',
        undefined,
        1024 * 1024,
      );

      const emitter = createResponseToNodeResponseEmitter();

      // the handler responds without reading the body (e.g. 401)
      const server = createHttp2Server((req, res) => {
        nodeRequestToServerRequestFactory(req as unknown as IncomingMessage, res as unknown as ServerResponse);
        emitter(createResponse({ status: 401, reasonPhrase: '' }), res as unknown as ServerResponse);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      const { port } = server.address() as AddressInfo;
      const session: ClientHttp2Session = connectHttp2(`http://127.0.0.1:${port}`);
      session.on('error', () => {});

      const post = (): Promise<string> =>
        new Promise((resolve) => {
          const stream = session.request({ ':method': 'POST', ':path': '/', 'content-length': 128 * 1024 });
          const status = { value: 'none' };
          // oxlint-disable-next-line functional/immutable-data
          stream.on('response', (headers) => (status.value = String(headers[':status'])));
          stream.on('error', (error: NodeJS.ErrnoException) => (status.value = error.code ?? error.message));
          stream.on('close', () => resolve(status.value));
          stream.resume();
          stream.end(Buffer.alloc(128 * 1024));
        });

      try {
        const statuses: Array<string> = [];

        // oxlint-disable-next-line functional/no-let
        for (let i = 0; i < 200; i++) {
          // oxlint-disable-next-line functional/immutable-data
          statuses.push(await post());
        }

        // unread stream data would reset the streams and the client sending on would reset the whole session
        // (NGHTTP2_ENHANCE_YOUR_CALM), failing the other requests on it
        expect(statuses).toEqual(Array.from({ length: 200 }, () => '401'));
      } finally {
        session.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    test('with invalid base url, fails fast at factory creation', () => {
      const [uriFactory, uriFactoryMocks] = useFunctionMock<UriFactory>([]);
      const [serverRequestFactory, serverRequestFactoryMocks] = useFunctionMock<ServerRequestFactory>([]);
      const [requestHelpers, requestHelpersMocks] = useObjectMock<RequestHelpers>([]);

      expect(() =>
        createNodeRequestToServerRequestFactory(uriFactory, serverRequestFactory, requestHelpers, 'not-a-url'),
      ).toThrow('Invalid URL');

      expect(uriFactoryMocks).toHaveLength(0);
      expect(serverRequestFactoryMocks).toHaveLength(0);
      expect(requestHelpersMocks).toHaveLength(0);
    });

    test.each([
      [false, true],
      [true, false],
    ])('with already closed response, with writableFinished %s', (writableFinished, aborted) => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'GET' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: '/' },
        { name: 'httpVersion', value: '1.1' },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: true },
        { name: 'writableFinished', value: writableFinished },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/',
        method: 'GET',
        protocolVersion: '1.1',
      });

      const serverRequest = createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
      )(nodeRequest, nodeResponse);

      expect(serverRequest.signal.aborted).toBe(aborted);

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test('with body, with request body timeout, with already closed request', () => {
      const [nodeRequest, nodeRequestMocks] = useObjectMock<IncomingMessage>([
        { name: 'method', value: 'POST' },
        { name: 'rawHeaders', value: [] },
        { name: 'url', value: '/path/to/route' },
        { name: 'httpVersion', value: '1.1' },
        { name: 'on', callback: (() => nodeRequest) as IncomingMessage['on'] },
        { name: 'closed', value: true },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'on', callback: (() => nodeResponse) as ServerResponse['on'] },
      ]);

      const { uriFactory, serverRequestFactory, requestHelpers, mocks } = useImplementationMocks({
        url: 'https://example.com/path/to/route',
        method: 'POST',
        protocolVersion: '1.1',
        withBody: true,
      });

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      createNodeRequestToServerRequestFactory(
        uriFactory,
        serverRequestFactory,
        requestHelpers,
        'https://example.com',
        50,
      )(nodeRequest, nodeResponse);

      // no timer is scheduled for an already closed request
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      setTimeoutSpy.mockRestore();

      expect(nodeRequestMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
      expectAllMocksCalled(mocks);
    });

    test.each([
      [new Error('aborted'), 'aborted'],
      [undefined, 'Request body has been closed before it ended'],
    ])('with body, with request body max bytes, with already closed request (error: %s)', async (error, expected) => {
      const nodeRequest = createStreamNodeRequest(new Readable({ read: () => {} }));
      nodeRequest.on('error', () => {});
      nodeRequest.destroy(error);
      await new Promise((resolve) => nodeRequest.once('close', resolve));

      const { serverRequest, mocks } = createLimitedServerRequest(nodeRequest);

      await expect(text(serverRequest.body)).rejects.toThrow(expected);

      expectAllMocksCalled(mocks);
    });
  });

  describe('createResponseToNodeResponseEmitter', () => {
    test('with node stream body', async () => {
      const response = createResponse({
        status: 201,
        reasonPhrase: 'Created',
        headers: {
          'x-custom': ['some-value1', 'some-value2'],
          'set-cookie': [
            'sessionId=abc123; Path=/; HttpOnly; Secure; SameSite=Lax',
            'ui_lang=en-US; Path=/; Max-Age=31536000; SameSite=Lax',
          ],
        },
        body: Readable.from([Buffer.from('some'), Buffer.from(' body')], { objectMode: false }),
      });

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(
        createWriteHead(201, 'Created', {
          'x-custom': ['some-value1', 'some-value2'],
          'set-cookie': [
            'sessionId=abc123; Path=/; HttpOnly; Secure; SameSite=Lax',
            'ui_lang=en-US; Path=/; Max-Age=31536000; SameSite=Lax',
          ],
        }),
      );

      createResponseToNodeResponseEmitter()(response, nodeResponse);

      await closed;

      // the ended body (closed afterwards) must not destroy the response
      await wait(0);

      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableFinished).toBe(true);
      expect(nodeResponse.destroyed).toBe(false);
    });

    test('with node stream body, with response not sent fast enough', async () => {
      const body = Readable.from([Buffer.from('some'), Buffer.from(' '), Buffer.from('body')], { objectMode: false });

      const pauseSpy = vi.spyOn(body, 'pause');

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}), true);

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      // the body got paused until the response got drained, then resumed
      expect(pauseSpy).toHaveBeenCalledTimes(3);
      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableFinished).toBe(true);
    });

    test('with paused node stream body', async () => {
      const body = Readable.from([Buffer.from('some body')], { objectMode: false });
      body.pause();

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableFinished).toBe(true);
    });

    test('with node stream body, corked for the last chunk only', async () => {
      const body = Readable.from([Buffer.from('some'), Buffer.from(' body')], { objectMode: false });

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      const writes: Array<boolean> = [];
      const write = nodeResponse.write.bind(nodeResponse);
      vi.spyOn(nodeResponse, 'write').mockImplementation((chunk: Buffer) => {
        writes.push(nodeResponse.writableCorked > 0);

        return write(chunk);
      });

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      // the first chunk gets written as it is, the last one together with the end
      expect(writes).toEqual([false, true]);
      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableCorked).toBe(0);
      expect(nodeResponse.writableFinished).toBe(true);
    });

    test('with async generator body, not corked', async () => {
      const body = (async function* () {
        yield Buffer.from('some');
        yield Buffer.from(' body');
      })();

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      const corkSpy = vi.spyOn(nodeResponse, 'cork');

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      // the end of a body still being read is unknown while writing a chunk: it is not delayed
      expect(corkSpy).not.toHaveBeenCalled();
      expect(Buffer.concat(chunks).toString()).toBe('some body');
    });

    test('with ended node stream body, with chunks left, corked for the last chunk only', async () => {
      const body = new PassThrough();
      body.write(Buffer.from('some'));
      body.write(Buffer.from(' body'));
      body.end();

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      const writes: Array<boolean> = [];
      const write = nodeResponse.write.bind(nodeResponse);
      vi.spyOn(nodeResponse, 'write').mockImplementation((chunk: Buffer) => {
        writes.push(nodeResponse.writableCorked > 0);

        return write(chunk);
      });

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      // the end got pushed already, but a chunk follows: node would merge chunks written while corked into one
      expect(writes).toEqual([false, true]);
      expect(Buffer.concat(chunks).toString()).toBe('some body');
    });

    test('with node stream body, with response not sent fast enough, with the last chunk', async () => {
      const body = Readable.from([Buffer.from('some'), Buffer.from(' body')], { objectMode: false });

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}), true);

      // the end comes after the next tick (node >= 26 does not emit the end of a paused body, node < 26 does)
      const end = nodeResponse.end.bind(nodeResponse);
      vi.spyOn(nodeResponse, 'end').mockImplementation(() => {
        setImmediate(() => end());

        return nodeResponse;
      });

      const uncorkSpy = vi.spyOn(nodeResponse, 'uncork');

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      // the corked last chunk gets sent on the next tick, the response drained
      expect(uncorkSpy).not.toHaveBeenCalled();

      await closed;

      // only the corked last chunk gets uncorked, the first one has not been corked
      expect(uncorkSpy).toHaveBeenCalledTimes(1);
      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableCorked).toBe(0);
      expect(nodeResponse.writableFinished).toBe(true);
    });

    test('with node stream body, with response not sent fast enough, with the last chunk uncorked already', async () => {
      const body = Readable.from([Buffer.from('some'), Buffer.from(' body')], { objectMode: false });

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}), true);

      // the response got uncorked before the next tick (e.g. by end(), node < 26 emits the end of a paused body)
      const uncork = nodeResponse.uncork.bind(nodeResponse);
      const write = nodeResponse.write.bind(nodeResponse);
      vi.spyOn(nodeResponse, 'write').mockImplementation((chunk: Buffer) => {
        const written = write(chunk);

        if (nodeResponse.writableCorked > 0) {
          uncork();
        }

        return written;
      });

      const uncorkSpy = vi.spyOn(nodeResponse, 'uncork');

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      // an uncorked response does not get uncorked again
      expect(uncorkSpy).not.toHaveBeenCalled();
      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableCorked).toBe(0);
      expect(nodeResponse.writableFinished).toBe(true);
    });

    test('with node stream body, sent by node within a single write', async () => {
      const emitter = createResponseToNodeResponseEmitter();

      const writes = Promise.withResolvers<number>();

      const server = createServer((_req, res) => {
        // every write of the socket (a single chunk or several ones at once) goes through _writeGeneric
        const writeSpy = vi.spyOn(res.socket as unknown as SocketWithWriteGeneric, '_writeGeneric');

        res.once('finish', () => writes.resolve(writeSpy.mock.calls.length));

        emitter(
          createResponse({
            headers: { 'content-type': ['text/plain'] },
            body: Readable.from([Buffer.from('some body')], { objectMode: false }),
          }),
          res,
        );
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

      try {
        const { port } = server.address() as AddressInfo;

        const raw = await new Promise<string>((resolve, reject) => {
          const socket = connect(port, '127.0.0.1', () => {
            socket.end('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
          });
          const received: Array<Buffer> = [];
          socket.on('data', (chunk: Buffer) => received.push(chunk));
          socket.on('end', () => resolve(Buffer.concat(received).toString()));
          socket.on('error', reject);
        });

        // head, chunk and terminating chunk at once, instead of head and chunk followed by the terminating chunk
        expect(await writes.promise).toBe(1);

        // the same bytes as before: chunked, the chunk and the terminating chunk
        expect(raw).toMatch(/^HTTP\/1\.1 200 OK\r\n/);
        expect(raw).toContain('\r\nTransfer-Encoding: chunked\r\n');
        expect(raw.endsWith('\r\n\r\n9\r\nsome body\r\n0\r\n\r\n')).toBe(true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    test('with headers, copied and defined as own properties', async () => {
      const values = Object.freeze(['value1', 'value2']);
      const protoValues = ['value3'];

      // a non-array iterable is no valid header value, but got sent before as well
      const iterableValues = new Set(['value4']) as unknown as ReadonlyArray<string>;

      const headers = Object.fromEntries([
        ['x-custom', values],
        ['__proto__', protoValues],
        ['x-iterable', iterableValues],
      ]);

      const writeHead = vi.fn((_statusCode: number, _reasonPhrase: string, _headers: OutgoingHttpHeaders) => undefined);

      const { nodeResponse, closed } = createStreamNodeResponse(writeHead as unknown as ServerResponse['writeHead']);

      createResponseToNodeResponseEmitter()(createResponse({ headers }), nodeResponse);

      await closed;

      const nodeHeaders = writeHead.mock.calls[0][2];

      expect(Object.getPrototypeOf(nodeHeaders)).toBeNull();
      expect(Object.entries(nodeHeaders)).toEqual([
        ['x-custom', ['value1', 'value2']],
        ['__proto__', 'value3'],
        ['x-iterable', ['value4']],
      ]);

      // node keeps the given arrays: the ones of the response must not be changeable through them
      expect(nodeHeaders['x-custom']).not.toBe(values);
      expect(Object.getOwnPropertyDescriptor(nodeHeaders, '__proto__')).toMatchObject({
        value: 'value3',
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });

    describe('with framing headers', () => {
      // what a proxy and the client get: a single framing (before: both headers, the body chunked)
      test('sent by node: a single framing', async () => {
        const emitter = createResponseToNodeResponseEmitter();

        const server = createServer((req, res) => {
          emitter(
            createResponse({
              headers:
                req.url === '/content-length'
                  ? { 'content-length': ['9'], 'transfer-encoding': ['chunked'] }
                  : { 'content-length': ['9', '10'], 'transfer-encoding': ['gzip'] },
              body: Readable.from([Buffer.from('some body')], { objectMode: false }),
            }),
            res,
          );
        });

        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

        try {
          const { port } = server.address() as AddressInfo;

          const request = (path: string) =>
            new Promise<string>((resolve, reject) => {
              const socket = connect(port, '127.0.0.1', () => {
                socket.end(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
              });
              const received: Array<Buffer> = [];
              socket.on('data', (chunk: Buffer) => received.push(chunk));
              socket.on('end', () => resolve(Buffer.concat(received).toString()));
              socket.on('error', reject);
            });

          const byContentLength = await request('/content-length');

          expect(framingOf(byContentLength)).toEqual(['content-length: 9']);
          expect(byContentLength.endsWith('\r\n\r\nsome body')).toBe(true);

          const chunked = await request('/chunked');

          expect(framingOf(chunked)).toEqual(['Transfer-Encoding: chunked']);
          expect(chunked.endsWith('\r\n\r\n9\r\nsome body\r\n0\r\n\r\n')).toBe(true);
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });

      test('a content-length next to a transfer-encoding: the transfer-encoding dropped', async () => {
        expect(
          await nodeHeadersOf({
            'x-custom': ['value'],
            'content-length': ['4'],
            'transfer-encoding': ['chunked'],
          }),
        ).toEqual({ 'x-custom': 'value', 'content-length': '4' });
      });

      test('a transfer-encoding (in any case): dropped', async () => {
        expect(await nodeHeadersOf({ 'transfer-encoding': ['chunked'] })).toEqual({});
        expect(await nodeHeadersOf({ 'Transfer-Encoding': ['gzip', 'chunked'] })).toEqual({});
      });

      test('a single decimal content-length (in any case): kept', async () => {
        expect(await nodeHeadersOf({ 'content-length': ['0'] })).toEqual({ 'content-length': '0' });
        expect(await nodeHeadersOf({ 'Content-Length': ['1234'] })).toEqual({ 'content-length': '1234' });
      });

      test('an invalid content-length: dropped', async () => {
        for (const value of ['', 'abc', '-1', '+4', '4.0', '0x10', ' 4', '4 ', 'a4', '4a', '4, 4']) {
          expect(await nodeHeadersOf({ 'content-length': [value] }), value).toEqual({});
        }
      });

      test('several content-lengths (also in different cases, the same values): dropped', async () => {
        expect(await nodeHeadersOf({ 'content-length': ['4', '5'] })).toEqual({});
        expect(await nodeHeadersOf({ 'content-length': ['4', '4'] })).toEqual({});
        expect(await nodeHeadersOf({ 'Content-Length': ['4'], 'content-length': ['4'] })).toEqual({});
        expect(await nodeHeadersOf({ 'content-length': [] })).toEqual({});
      });
    });

    test('with body, without pipeline', async () => {
      const abortSpy = vi.spyOn(AbortController.prototype, 'abort');

      const { nodeResponse, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse(), nodeResponse);

      await closed;

      // pipeline would abort its internal AbortController, even on success (a DOMException with a stack trace)
      expect(abortSpy).not.toHaveBeenCalled();

      abortSpy.mockRestore();
    });

    test('with web stream body', async () => {
      const response = createResponse({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('some body'));
            controller.close();
          },
        }),
      });

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(response, nodeResponse);

      await closed;

      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableFinished).toBe(true);
    });

    test('with web stream body, with response closed before it has been sent', async () => {
      const cancelled = Promise.withResolvers<unknown>();

      const response = createResponse({
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('partial'));
            // stays open: never closes and never enqueues again
          },
          cancel(reason) {
            cancelled.resolve(reason);
          },
        }),
      });

      const { nodeResponse, chunks } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(response, nodeResponse);

      await wait(10);

      expect(Buffer.concat(chunks).toString()).toBe('partial');

      // the client disconnected: the web stream gets cancelled even while a read is pending
      nodeResponse.destroy();

      expect(await cancelled.promise).toBeNull();
    });

    test('with async generator body', async () => {
      const response = createResponse({
        body: (async function* () {
          yield Buffer.from('some');
          yield Buffer.from(' body');
        })(),
      });

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      const fromSpy = vi.spyOn(Readable, 'from');

      createResponseToNodeResponseEmitter()(response, nodeResponse);

      // not in object mode: the backpressure is based on bytes, not on the number of chunks
      expect((fromSpy.mock.results[0].value as Readable).readableObjectMode).toBe(false);

      fromSpy.mockRestore();

      await closed;

      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(nodeResponse.writableFinished).toBe(true);
    });

    test('with async generator body, with response closed before it has been sent', async () => {
      const returned = Promise.withResolvers<unknown>();
      const caught = vi.fn();

      const response = createResponse({
        body: (async function* () {
          try {
            yield Buffer.from('partial');
            // a further chunk gets requested, but is not ready before the client disconnects
            await wait(20);
            yield Buffer.from('never sent');
          } catch (error) {
            caught(error);
          } finally {
            returned.resolve(undefined);
          }
        })(),
      });

      const { nodeResponse, chunks } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(response, nodeResponse);

      await wait(10);

      nodeResponse.destroy();

      await returned.promise;

      // returned, not thrown into: the generator does not see an error
      expect(caught).not.toHaveBeenCalled();
      expect(Buffer.concat(chunks).toString()).toBe('partial');
    });

    test('with failing body', async () => {
      const error = new Error('upstream failed');

      const body = new Readable({ read() {} });
      body.push('partial');

      const { nodeResponse, chunks } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await wait(0);

      body.destroy(error);

      await wait(0);

      // the client must not take the truncated body for a complete one
      expect(Buffer.concat(chunks).toString()).toBe('partial');
      expect(nodeResponse.destroyed).toBe(true);
      expect((nodeResponse as unknown as Writable).errored).toBe(error);
    });

    test('with failing body, without close', async () => {
      const error = new Error('upstream failed');

      // a body which does not get destroyed on error, therefore never closes
      const body = new Readable({ read() {}, autoDestroy: false });

      const { nodeResponse } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      body.emit('error', error);

      await wait(0);

      // the error itself destroys the response (and not a close of the body)
      expect(nodeResponse.destroyed).toBe(true);
      expect((nodeResponse as unknown as Writable).errored).toBe(error);
    });

    test('with body closed before it ended', async () => {
      const body = new Readable({ read() {} });
      body.push('partial');

      const { nodeResponse } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await wait(0);

      // destroyed without an error: still not a complete body
      body.destroy();

      await wait(0);

      expect(nodeResponse.destroyed).toBe(true);
      expect((nodeResponse as unknown as Writable).errored?.message).toBe(
        'Response body has been closed before it ended',
      );
    });

    test('with response closed before it has been sent', async () => {
      const body = new Readable({ read() {} });
      body.push('partial');

      const { nodeResponse } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await wait(0);

      // the client disconnected
      nodeResponse.destroy();

      await wait(0);

      // destroyed without an error: nothing went wrong with the body itself
      expect(body.destroyed).toBe(true);
      expect(body.errored).toBeNull();
    });

    test('with response sent, with body not destroyed on end', async () => {
      // a body which does not get destroyed once ended: the sent response must not destroy it either
      const body = new Readable({ read() {}, autoDestroy: false });
      body.push('some body');
      body.push(null);

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      expect(Buffer.concat(chunks).toString()).toBe('some body');
      expect(body.destroyed).toBe(false);
    });

    test('with body, with response send timeout, with stalling response', async () => {
      // stays open: never ends
      const body = new Readable({ read() {} });

      const { nodeResponse, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      const responseToNodeResponseEmitter = createResponseToNodeResponseEmitter(50);

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      responseToNodeResponseEmitter(createResponse({ body }), nodeResponse);

      // the timeout must not keep the process alive
      expect((setTimeoutSpy.mock.results[0].value as NodeJS.Timeout).hasRef()).toBe(false);

      setTimeoutSpy.mockRestore();

      await closed;

      expect((nodeResponse as unknown as Writable).errored?.message).toBe(
        'Response has not been fully sent within 50ms',
      );

      // the stalling body gets stopped as well
      expect(body.destroyed).toBe(true);
    });

    test('with body, with response send timeout, with response sent in time', async () => {
      const { nodeResponse, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter(50)(createResponse(), nodeResponse);

      await closed;

      // the response has been fully sent: the timeout gets cleared and must not destroy the response
      await wait(100);

      expect(nodeResponse.writableFinished).toBe(true);
      expect(nodeResponse.destroyed).toBe(false);
    });

    test.each([NaN, Infinity, -1, 0, 1.5, 2 ** 31])(
      'with invalid response send timeout ms %s',
      (responseSendTimeoutMs) => {
        expect(() => createResponseToNodeResponseEmitter(responseSendTimeoutMs)).toThrow(
          `Response send timeout ms "${responseSendTimeoutMs}" must be an integer between 1 and 2147483647`,
        );
      },
    );

    test.each([1, 2 ** 31 - 1])('with valid response send timeout ms %s', (responseSendTimeoutMs) => {
      expect(() => createResponseToNodeResponseEmitter(responseSendTimeoutMs)).not.toThrow();
    });

    test('with already destroyed body', () => {
      const body = new Readable({ read() {} });
      body.on('error', () => {});
      body.destroy(new Error('upstream failed'));

      // nothing gets written to the response (a call would fail with a missing mock)
      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([]);

      const responseToNodeResponseEmitter = createResponseToNodeResponseEmitter();

      expect(() => responseToNodeResponseEmitter(createResponse({ body }), nodeResponse)).toThrow(
        'Response body has already been destroyed',
      );

      expect(nodeResponseMocks).toHaveLength(0);
    });

    test('with already ended body', async () => {
      const body = Readable.from([]);
      body.resume();
      await new Promise((resolve) => body.once('close', resolve));

      // an ended body gets destroyed as well (autoDestroy): it still gets sent
      expect(body.destroyed).toBe(true);
      expect(body.readableEnded).toBe(true);

      const { nodeResponse, chunks, closed } = createStreamNodeResponse(createWriteHead(200, 'OK', {}));

      createResponseToNodeResponseEmitter()(createResponse({ body }), nodeResponse);

      await closed;

      expect(chunks).toHaveLength(0);
      expect(nodeResponse.writableFinished).toBe(true);
      expect(nodeResponse.destroyed).toBe(false);
    });
    test('with node stream body, with writeHead error', () => {
      const error = new TypeError('Invalid character in header content ["x-custom"]');

      const [body, bodyMocks] = useObjectMock<{ destroy: () => void } & Body>([
        // the type check, followed by the call
        { name: 'destroy', callback: () => undefined },
        { name: 'destroy', parameters: [] },
      ]);

      const response = createResponse({ headers: { 'x-custom': ['somevalue'] }, body });

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'destroyed', value: false },
        { name: 'writeHead', callback: createWriteHead(200, 'OK', { 'x-custom': 'somevalue' }, error) },
      ]);

      const responseToNodeResponseEmitter = createResponseToNodeResponseEmitter();

      expect(() => responseToNodeResponseEmitter(response, nodeResponse)).toThrow(error);

      expect(bodyMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
    });

    test('with web stream body, with writeHead error', () => {
      const error = new TypeError('Invalid character in header content ["x-custom"]');

      const [body, bodyMocks] = useObjectMock<{ destroy?: () => void; cancel: () => Promise<void> } & Body>([
        { name: 'destroy', value: undefined },
        // the type check, followed by the call
        { name: 'cancel', callback: () => Promise.resolve() },
        { name: 'cancel', parameters: [], return: Promise.resolve() },
      ]);

      const response = createResponse({ body });

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'destroyed', value: false },
        { name: 'writeHead', callback: createWriteHead(200, 'OK', {}, error) },
      ]);

      const responseToNodeResponseEmitter = createResponseToNodeResponseEmitter();

      expect(() => responseToNodeResponseEmitter(response, nodeResponse)).toThrow(error);

      expect(bodyMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
    });

    test('with locked web stream body, with writeHead error', async () => {
      const error = new TypeError('Invalid character in header content ["x-custom"]');

      const [body, bodyMocks] = useObjectMock<{ destroy?: () => void; cancel: () => Promise<void> } & Body>([
        { name: 'destroy', value: undefined },
        // the type check, followed by the call
        { name: 'cancel', callback: () => Promise.resolve() },
        { name: 'cancel', callback: () => Promise.reject(new TypeError('Cannot cancel a locked stream')) },
      ]);

      const response = createResponse({ body });

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'destroyed', value: false },
        { name: 'writeHead', callback: createWriteHead(200, 'OK', {}, error) },
      ]);

      const responseToNodeResponseEmitter = createResponseToNodeResponseEmitter();

      expect(() => responseToNodeResponseEmitter(response, nodeResponse)).toThrow(error);

      // the rejected cancel must not end up as an unhandled rejection
      await wait(0);

      expect(bodyMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
    });

    test('with async generator body, with writeHead error', () => {
      const error = new TypeError('Invalid character in header content ["x-custom"]');

      const [body, bodyMocks] = useObjectMock<{ destroy?: () => void; cancel?: () => Promise<void> } & Body>([
        { name: 'destroy', value: undefined },
        { name: 'cancel', value: undefined },
      ]);

      const response = createResponse({ body });

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([
        { name: 'closed', value: false },
        { name: 'destroyed', value: false },
        { name: 'writeHead', callback: createWriteHead(200, 'OK', {}, error) },
      ]);

      const responseToNodeResponseEmitter = createResponseToNodeResponseEmitter();

      expect(() => responseToNodeResponseEmitter(response, nodeResponse)).toThrow(error);

      expect(bodyMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
    });

    test('with locked web stream body', () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      });
      body.getReader();

      // nothing gets written to the response and no timeout is scheduled
      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>([]);
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      const responseToNodeResponseEmitter = createResponseToNodeResponseEmitter(50);

      expect(() => responseToNodeResponseEmitter(createResponse({ body }), nodeResponse)).toThrow(
        'Response body is locked',
      );
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      setTimeoutSpy.mockRestore();
      expect(nodeResponseMocks).toHaveLength(0);
    });

    test.each([
      [true, false],
      [false, true],
    ])('with already closed (%s) or destroyed (%s) response', (closed, destroyed) => {
      const [body, bodyMocks] = useObjectMock<{ destroy: () => void } & Body>([
        { name: 'destroy', callback: () => undefined },
        { name: 'destroy', parameters: [] },
      ]);

      const [nodeResponse, nodeResponseMocks] = useObjectMock<ServerResponse>(
        closed
          ? [{ name: 'closed', value: true }]
          : [
              { name: 'closed', value: false },
              { name: 'destroyed', value: destroyed },
            ],
      );

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      createResponseToNodeResponseEmitter(50)(createResponse({ body }), nodeResponse);

      expect(setTimeoutSpy).not.toHaveBeenCalled();

      setTimeoutSpy.mockRestore();
      expect(bodyMocks).toHaveLength(0);
      expect(nodeResponseMocks).toHaveLength(0);
    });
  });
});
